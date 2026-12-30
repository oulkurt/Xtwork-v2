// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalFetch:off globalDate:off cryptoRandomUUID:off runEffectInsideEffect:off
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Undici from "undici";
import {
  ARTIFACT_COLLAB_MAX_UPLOAD_BYTES,
  type ArtifactCollabMode,
  type ArtifactCollabSessionInfo,
  type OpenArtifactType,
  type TeamArtifactSummary,
} from "../../../../packages/shared/src/xtworkTeam.ts";
import {
  COLLAB_RELAY_PRESENCE_BUDGET_PER_MINUTE,
  COLLAB_RELAY_RATE_LIMIT_PER_MINUTE,
  COLLAB_WS_CLOSE_REVOKED,
  MemberArtifactCollabBridge,
  RelayPresenceThrottler,
  TeamArtifactCollabHost,
  type CollabUpstreamHttpResult,
  type CollabUpstreamWs,
  type CollabViewerIdentity,
} from "./teamArtifactCollabBridge.ts";
import { makeTeamService, type TeamService } from "./teamService.ts";

const testLayer = Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer);
const rawFetch = Undici.fetch as unknown as typeof fetch;

const CHANNEL_ID = "general";

interface RecordedUpstreamHttp {
  readonly viewer: CollabViewerIdentity;
  readonly artifactId: string;
  readonly artifactType: OpenArtifactType;
  readonly method: string;
  readonly upstreamPath: string;
  readonly headers: Record<string, string>;
  readonly body: Buffer | null;
}

interface FakeUpstreamWsPair {
  readonly upstream: CollabUpstreamWs;
  readonly received: Array<string | Buffer>;
  readonly closeEvents: Array<{ readonly code: number | undefined; readonly reason: string | undefined }>;
  readonly sendToClient: (data: string | Buffer) => void;
  readonly closeFromUpstream: (code?: number, reason?: string) => void;
}

function createFakeUpstreamWs(): FakeUpstreamWsPair {
  const received: Array<string | Buffer> = [];
  const closeEvents: Array<{ readonly code: number | undefined; readonly reason: string | undefined }> = [];
  const messageHandlers: Array<(data: string | Buffer, isBinary: boolean) => void> = [];
  const closeHandlers: Array<(code: number, reason: string) => void> = [];

  const upstream: CollabUpstreamWs = {
    send(data: string | Buffer) {
      received.push(data);
    },
    close(code?: number, reason?: string) {
      closeEvents.push({ code, reason });
    },
    onMessage(handler) {
      messageHandlers.push(handler);
    },
    onClose(handler) {
      closeHandlers.push(handler);
    },
  };

  return {
    upstream,
    received,
    closeEvents,
    sendToClient(data: string | Buffer) {
      const isBinary = Buffer.isBuffer(data);
      for (const handler of messageHandlers) {
        handler(data, isBinary);
      }
    },
    closeFromUpstream(code = 1000, reason = "upstream closed") {
      for (const handler of closeHandlers) {
        handler(code, reason);
      }
    },
  };
}

function makeArtifactSummary(input: {
  readonly artifactId: string;
  readonly artifactType: OpenArtifactType;
  readonly title: string;
}): TeamArtifactSummary {
  return {
    artifactId: input.artifactId,
    artifactUrl: `open-artifacts://artifact/${input.artifactId}`,
    artifactType: input.artifactType,
    title: input.title,
    previewUrl: `/api/team/artifacts/${encodeURIComponent(input.artifactId)}/snapshot`,
    exportFormats: input.artifactType === "page" ? ["html", "zip"] : ["markdown", "html", "zip"],
    validationStatus: "not_applicable",
    sourceMode: "native_tool",
  };
}

async function joinMember(
  port: number,
  code: string,
  name: string,
): Promise<{ readonly token: string; readonly memberId: string }> {
  const response = await rawFetch(`http://127.0.0.1:${port}/api/team/join`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, name }),
  });
  assert.equal(response.status, 200, `join failed with ${response.status}`);
  const payload = (await response.json()) as {
    token: string;
    member: { id: string };
  };
  return { token: payload.token, memberId: payload.member.id };
}

function sendRawHttpRequest(input: {
  readonly port: number;
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly chunks?: ReadonlyArray<Buffer>;
  readonly flushOnly?: boolean;
}): Promise<{ readonly status: number; readonly body: string; readonly headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: input.port,
        method: input.method,
        path: input.path,
        headers: input.headers,
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          parts.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        });
        res.on("end", () => {
          settled = true;
          if (input.flushOnly && !req.destroyed) {
            req.destroy();
          }
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(parts).toString("utf8"),
            headers: res.headers,
          });
        });
      },
    );
    req.on("error", (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    req.on("response", () => {
      settled = true;
    });
    if (input.flushOnly) {
      req.flushHeaders();
      return;
    }
    if (input.chunks && input.chunks.length > 0) {
      for (const chunk of input.chunks) {
        if (!req.destroyed) {
          req.write(chunk);
        }
      }
    }
    if (!req.destroyed) {
      req.end();
    }
  });
}

function captureCollabHostHttp(
  host: TeamArtifactCollabHost,
  input: {
    readonly artifactId: string;
    readonly method: string;
    readonly url: string;
    readonly headers: Record<string, string>;
    readonly chunks?: ReadonlyArray<Buffer>;
  },
): Promise<{ readonly status: number; readonly body: string }> {
  const store = {
    inspectMemberTokenStatus: (token: string) =>
      token === "xtm_valid_cap_token"
        ? {
            status: "active" as const,
            member: {
              id: "member-cap",
              name: "CapTester",
              avatar: null,
              role: "member" as const,
              status: "active" as const,
              online: true,
              invitedAt: "2026-01-01T00:00:00.000Z",
              joinedAt: "2026-01-01T00:00:00.000Z",
              revokedAt: null,
              lastSeenAt: null,
            },
          }
        : { status: "unknown" as const },
    findMessageArtifact: (artifactId: string) =>
      artifactId === input.artifactId
        ? {
            channelId: CHANNEL_ID,
            artifact: {
              artifactType: "docs" as const,
              title: "Cap Doc",
              artifactUrl: `open-artifacts://artifact/${artifactId}`,
            },
          }
        : null,
    getChannel: () => ({
      id: CHANNEL_ID,
      name: CHANNEL_ID,
      kind: "channel" as const,
      linkedThreadId: null,
      messageCount: 1,
      lastMessageSeq: 1,
      lastMessageAt: null,
      generating: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      archivedAt: null,
      artifactCollabMode: "editor" as const,
    }),
    touchMemberSeen: () => undefined,
  };
  const reqStream = new PassThrough();
  const req = Object.assign(reqStream, {
    method: input.method,
    url: input.url,
    headers: input.headers,
  }) as unknown as IncomingMessage;
  let status = 0;
  let body = "";
  const res = {
    writeHead(code: number) {
      status = code;
      return this;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        body += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
      return this;
    },
  } as unknown as ServerResponse;

  const handled = host.handleHttp(store, req, res, input.artifactId);
  if (input.chunks && input.chunks.length > 0) {
    for (const chunk of input.chunks) {
      if (!reqStream.destroyed) {
        reqStream.write(chunk);
      }
    }
  }
  if (!reqStream.destroyed) {
    reqStream.end();
  }
  return handled.then(() => ({ status, body }));
}

function bootCollabFixture(
  dir: string,
  options?: {
    readonly artifacts?: ReadonlyArray<TeamArtifactSummary>;
    readonly maxUploadBytes?: number;
    readonly initialMode?: ArtifactCollabMode;
  },
) {
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    const httpCalls: RecordedUpstreamHttp[] = [];
    const wsConnections: Array<{
      readonly viewer: CollabViewerIdentity;
      readonly artifactId: string;
      readonly upstreamPath: string;
      readonly pair: FakeUpstreamWsPair;
    }> = [];
    const seededArtifacts = options?.artifacts ?? [
      makeArtifactSummary({ artifactId: "art_docs1", artifactType: "docs", title: "设计方案文档" }),
      makeArtifactSummary({ artifactId: "art_page1", artifactType: "page", title: "交互原型页" }),
    ];

    const svc: TeamService = makeTeamService({
      stateDir: path.join(dir, "team-state"),
      bindHost: "127.0.0.1",
      defaultPort: 0,
      onAskAi: async () => ({
        text: "已生成协作作品。",
        messageId: "tm_collab_seed_1",
        artifacts: seededArtifacts,
      }),
      artifactCollabUpstream: {
        ...(options?.maxUploadBytes !== undefined ? { maxUploadBytes: options.maxUploadBytes } : {}),
        onHttp: async (input): Promise<CollabUpstreamHttpResult> => {
          httpCalls.push(input);
          const payload = JSON.stringify({
            ok: true,
            method: input.method,
            upstreamPath: input.upstreamPath,
            viewer: input.viewer,
            receivedHeaders: input.headers,
            bodyLength: input.body?.length ?? 0,
          });
          return {
            status: 200,
            headers: { "content-type": "application/json; charset=utf-8" },
            body: Buffer.from(payload, "utf8"),
          };
        },
        onWs: (input) => {
          const pair = createFakeUpstreamWs();
          wsConnections.push({
            viewer: input.viewer,
            artifactId: input.artifactId,
            upstreamPath: input.upstreamPath,
            pair,
          });
          return pair.upstream;
        },
      },
    });
    yield* Effect.addFinalizer(() => Effect.promise(() => svc.close()));

    const status = yield* Effect.promise(() => svc.enableHost({ teamName: "Collab Security Team" }));
    const port = status.host?.port ?? 0;
    assert.ok(port > 0, "team host must listen on ephemeral port");

    if (options?.initialMode !== undefined) {
      svc.setChannelArtifactCollabMode(CHANNEL_ID, options.initialMode);
    }

    const assistantReady = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for seeded artifact message")), 5000);
      const unsub = svc.subscribe((event) => {
        if (event.type === "team_message_added" && event.data.role === "assistant") {
          clearTimeout(timer);
          unsub();
          resolve();
        }
      });
    });
    yield* Effect.promise(() =>
      svc.submitMessage(CHANNEL_ID, {
        text: "请输出协作产物",
        askTeamAi: true,
      }),
    );
    yield* Effect.promise(() => assistantReady);

    const invite = svc.createInvite({ name: "Collab Member" });
    const member = yield* Effect.promise(() => joinMember(port, invite.code, "Alice"));

    return { svc, port, member, httpCalls, wsConnections };
  });
}

describe("team artifact collaboration security and protocol invariants", () => {
  it.live("resolves host token to channel-scoped role and rejects invalid/missing tokens or unlinked artifacts", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-collab-auth-" });
        const fixture = yield* bootCollabFixture(dir);
        const base = `http://127.0.0.1:${fixture.port}/api/team/artifacts`;

        const missingAuth = yield* Effect.promise(() => rawFetch(`${base}/art_docs1/collab/_api/state`));
        assert.equal(missingAuth.status, 401);
        const missingPayload = (yield* Effect.promise(() => missingAuth.json())) as { code?: string };
        assert.equal(missingPayload.code, "MISSING_TOKEN");

        const invalidAuth = yield* Effect.promise(() =>
          rawFetch(`${base}/art_docs1/collab/_api/state`, {
            headers: { Authorization: "Bearer xtm_invalid_token_000000000000" },
          }),
        );
        assert.equal(invalidAuth.status, 403);
        const invalidPayload = (yield* Effect.promise(() => invalidAuth.json())) as { code?: string };
        assert.equal(invalidPayload.code, "NOT_A_MEMBER");

        const invalidSession = yield* Effect.promise(() =>
          rawFetch(`${base}/art_docs1/collab-session`, {
            headers: { Authorization: "Bearer xtm_invalid_token_000000000000" },
          }),
        );
        assert.equal(invalidSession.status, 403);
        const invalidSessionPayload = (yield* Effect.promise(() => invalidSession.json())) as { code?: string };
        assert.equal(invalidSessionPayload.code, "NOT_A_MEMBER");

        const unlinkedArtifact = yield* Effect.promise(() =>
          rawFetch(`${base}/art_not_in_channel/collab/_api/state`, {
            headers: { Authorization: `Bearer ${fixture.member.token}` },
          }),
        );
        assert.equal(unlinkedArtifact.status, 403);
        const unlinkedPayload = (yield* Effect.promise(() => unlinkedArtifact.json())) as { code?: string };
        assert.equal(unlinkedPayload.code, "ARTIFACT_CHANNEL_FORBIDDEN");

        const expectations: ReadonlyArray<{ readonly mode: ArtifactCollabMode; readonly expectedRole: "viewer" | "commenter" | "editor" }> = [
          { mode: "readonly", expectedRole: "viewer" },
          { mode: "commenter", expectedRole: "commenter" },
          { mode: "editor", expectedRole: "editor" },
        ];

        for (const item of expectations) {
          const updatedChannel = fixture.svc.setChannelArtifactCollabMode(CHANNEL_ID, item.mode);
          assert.equal(updatedChannel.artifactCollabMode, item.mode);

          const sessionRes = yield* Effect.promise(() =>
            rawFetch(`${base}/art_docs1/collab-session?channelId=${CHANNEL_ID}`, {
              headers: { Authorization: `Bearer ${fixture.member.token}` },
            }),
          );
          assert.equal(sessionRes.status, 200);
          const session = (yield* Effect.promise(() => sessionRes.json())) as ArtifactCollabSessionInfo;
          assert.equal(session.mode, item.mode);
          assert.equal(session.role, item.expectedRole);
          assert.equal(session.collaborative, true);
          assert.equal(session.pageReadOnlySandbox, false);

          const proxyRes = yield* Effect.promise(() =>
            rawFetch(`${base}/art_docs1/collab/_api/state`, {
              headers: { Authorization: `Bearer ${fixture.member.token}` },
            }),
          );
          assert.equal(proxyRes.status, 200);
          const proxyJson = (yield* Effect.promise(() => proxyRes.json())) as {
            viewer: CollabViewerIdentity;
          };
          assert.equal(proxyJson.viewer.id, fixture.member.memberId);
          assert.equal(proxyJson.viewer.name, "Alice");
          assert.equal(proxyJson.viewer.role, item.expectedRole);
        }

        const wrongChannelSession = yield* Effect.promise(() =>
          rawFetch(`${base}/art_docs1/collab-session?channelId=other-channel`, {
            headers: { Authorization: `Bearer ${fixture.member.token}` },
          }),
        );
        assert.equal(wrongChannelSession.status, 403);
        const wrongChannelPayload = (yield* Effect.promise(() => wrongChannelSession.json())) as { code?: string };
        assert.equal(wrongChannelPayload.code, "ARTIFACT_CHANNEL_FORBIDDEN");
      }),
    ).pipe(Effect.provide(testLayer)),
  );

  it.live("prevents loopback owner escalation by stripping spoofed headers and blocking host-local actions", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-collab-escalation-" });
        const fixture = yield* bootCollabFixture(dir, { initialMode: "editor" });
        const base = `http://127.0.0.1:${fixture.port}/api/team/artifacts/art_docs1/collab`;

        const spoofRes = yield* Effect.promise(() =>
          rawFetch(`${base}/_api/doc`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${fixture.member.token}`,
              "Content-Type": "application/json",
              "x-oa-owner": "1",
              "x-oa-guest": "0",
              "x-oa-viewer-role": "owner",
              "x-oa-viewer-id": "organizer",
              "x-oa-viewer-name": "SpoofedOrganizer",
              "x-forwarded-for": "127.0.0.1",
              "x-forwarded-host": "127.0.0.1:23111",
              "x-forwarded-proto": "http",
              "x-real-ip": "127.0.0.1",
              cookie: "oa_owner=1; session=stolen",
              "x-custom-allowed": "keep-me",
            },
            body: JSON.stringify({ patch: "hello" }),
          }),
        );
        assert.equal(spoofRes.status, 200);
        const recorded = fixture.httpCalls[fixture.httpCalls.length - 1];
        assert.ok(recorded !== undefined);
        assert.equal(recorded.viewer.id, fixture.member.memberId);
        assert.equal(recorded.viewer.name, "Alice");
        assert.equal(recorded.viewer.role, "editor");
        assert.notEqual(recorded.headers["x-oa-viewer-role"], "owner");
        assert.equal(recorded.headers["x-oa-viewer-id"], encodeURIComponent(fixture.member.memberId));
        assert.equal(recorded.headers["x-oa-viewer-name"], encodeURIComponent("Alice"));
        assert.equal(recorded.headers["x-oa-viewer-role"], "editor");
        assert.equal(recorded.headers["x-oa-owner"], undefined);
        assert.equal(recorded.headers["x-oa-guest"], undefined);
        assert.equal(recorded.headers["x-forwarded-for"], undefined);
        assert.equal(recorded.headers["x-forwarded-host"], undefined);
        assert.equal(recorded.headers["x-forwarded-proto"], undefined);
        assert.equal(recorded.headers["x-real-ip"], undefined);
        assert.equal(recorded.headers["cookie"], undefined);
        assert.equal(recorded.headers["authorization"], undefined);
        assert.equal(recorded.headers["x-custom-allowed"], "keep-me");

        const blockedPaths = [
          "/_api/download",
          "/_api/download/report.pdf",
          "/_api/open-folder",
          "/_api/host",
          "/_api/host/info",
          "/_api/mcp",
          "/_api/mcp/tools",
          "/_api/chrome",
          "/_api/browser",
          "/_api/share",
          "/_api/lan",
          "/_api/agent/send",
          "/_api/comments/send",
          "/_api/data/refresh",
        ];
        const callsBeforeBlocked = fixture.httpCalls.length;
        for (const blockedPath of blockedPaths) {
          const getBlocked = yield* Effect.promise(() =>
            rawFetch(`${base}${blockedPath}`, {
              method: "GET",
              headers: { Authorization: `Bearer ${fixture.member.token}` },
            }),
          );
          assert.equal(getBlocked.status, 403, `GET ${blockedPath} must be forbidden`);
          const getBody = (yield* Effect.promise(() => getBlocked.json())) as { code?: string };
          assert.equal(getBody.code, "COLLAB_HOST_ACTION_FORBIDDEN");

          const postBlocked = yield* Effect.promise(() =>
            rawFetch(`${base}${blockedPath}`, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${fixture.member.token}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ prompt: "run shell" }),
            }),
          );
          assert.equal(postBlocked.status, 403, `POST ${blockedPath} must be forbidden`);
          const postBody = (yield* Effect.promise(() => postBlocked.json())) as { code?: string };
          assert.equal(postBody.code, "COLLAB_HOST_ACTION_FORBIDDEN");
        }
        assert.equal(
          fixture.httpCalls.length,
          callsBeforeBlocked,
          "blocked host-local actions must never reach upstream",
        );
      }),
    ).pipe(Effect.provide(testLayer)),
  );

  it.live("enforces write gating across readonly, commenter, and editor channel modes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-collab-write-gate-" });
        const fixture = yield* bootCollabFixture(dir, { initialMode: "readonly" });
        const base = `http://127.0.0.1:${fixture.port}/api/team/artifacts/art_docs1/collab`;
        const authHeaders = {
          Authorization: `Bearer ${fixture.member.token}`,
          "Content-Type": "application/json",
        };

        const roGet = yield* Effect.promise(() =>
          rawFetch(`${base}/_api/doc`, { method: "GET", headers: authHeaders }),
        );
        assert.equal(roGet.status, 200);

        for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
          const roWrite = yield* Effect.promise(() =>
            rawFetch(`${base}/_api/doc`, {
              method,
              headers: authHeaders,
              ...(method === "DELETE" ? {} : { body: JSON.stringify({ op: "edit" }) }),
            }),
          );
          assert.equal(roWrite.status, 403, `readonly ${method} must be blocked`);
          const body = (yield* Effect.promise(() => roWrite.json())) as { code?: string };
          assert.equal(body.code, "COLLAB_READ_ONLY");
        }
        const roComment = yield* Effect.promise(() =>
          rawFetch(`${base}/_api/comments`, {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({ text: "comment" }),
          }),
        );
        assert.equal(roComment.status, 403);
        assert.equal(((yield* Effect.promise(() => roComment.json())) as { code?: string }).code, "COLLAB_READ_ONLY");

        fixture.svc.setChannelArtifactCollabMode(CHANNEL_ID, "commenter");
        for (const allowedPath of ["/_api/comments", "/_api/comments/thread-1", "/_api/presence", "/_api/room/emit"]) {
          const allowedRes = yield* Effect.promise(() =>
            rawFetch(`${base}${allowedPath}`, {
              method: "POST",
              headers: authHeaders,
              body: JSON.stringify({ ok: true }),
            }),
          );
          assert.equal(allowedRes.status, 200, `commenter POST ${allowedPath} must succeed`);
        }
        for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
          const deniedMutation = yield* Effect.promise(() =>
            rawFetch(`${base}/_api/doc`, {
              method,
              headers: authHeaders,
              ...(method === "DELETE" ? {} : { body: JSON.stringify({ content: "mutated" }) }),
            }),
          );
          assert.equal(deniedMutation.status, 403, `commenter ${method} /_api/doc must be blocked`);
          const body = (yield* Effect.promise(() => deniedMutation.json())) as { code?: string };
          assert.equal(body.code, "COLLAB_COMMENTER_ONLY");
        }

        fixture.svc.setChannelArtifactCollabMode(CHANNEL_ID, "editor");
        for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
          const allowedMutation = yield* Effect.promise(() =>
            rawFetch(`${base}/_api/doc`, {
              method,
              headers: authHeaders,
              ...(method === "DELETE" ? {} : { body: JSON.stringify({ content: "edited" }) }),
            }),
          );
          assert.equal(allowedMutation.status, 200, `editor ${method} /_api/doc must succeed`);
        }
      }),
    ).pipe(Effect.provide(testLayer)),
  );

  it.live("closes active collab websockets with code 4001 on member revocation and blocks subsequent access", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-collab-revoke-" });
        const fixture = yield* bootCollabFixture(dir, { initialMode: "editor" });

        const wsUrl = `ws://127.0.0.1:${fixture.port}/api/team/artifacts/art_docs1/collab/ws?token=${encodeURIComponent(fixture.member.token)}`;
        const ws = new WebSocket(wsUrl);
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              ws.onopen = () => resolve();
              ws.onerror = () => reject(new Error("collab websocket failed to connect"));
            }),
        );

        const messageReceived = new Promise<string>((resolve) => {
          ws.onmessage = (event) => resolve(String(event.data));
        });
        assert.equal(fixture.wsConnections.length, 1);
        const activeUpstream = fixture.wsConnections[0]!;
        assert.equal(activeUpstream.viewer.id, fixture.member.memberId);
        assert.equal(activeUpstream.viewer.role, "editor");
        activeUpstream.pair.sendToClient("sync-ready");
        const clientPayload = yield* Effect.promise(() => messageReceived);
        assert.equal(clientPayload, "sync-ready");

        const closedPromise = new Promise<{ readonly code: number; readonly reason: string }>((resolve) => {
          ws.onclose = (event) => resolve({ code: event.code, reason: event.reason });
        });

        fixture.svc.revokeMember(fixture.member.memberId);
        const closeEvent = yield* Effect.promise(() => closedPromise);
        assert.equal(closeEvent.code, COLLAB_WS_CLOSE_REVOKED);
        assert.equal(closeEvent.code, 4001);

        const httpAfterRevoke = yield* Effect.promise(() =>
          rawFetch(`http://127.0.0.1:${fixture.port}/api/team/artifacts/art_docs1/collab/_api/state`, {
            headers: { Authorization: `Bearer ${fixture.member.token}` },
          }),
        );
        assert.equal(httpAfterRevoke.status, 403);
        const httpAfterRevokePayload = (yield* Effect.promise(() => httpAfterRevoke.json())) as { code?: string };
        assert.equal(httpAfterRevokePayload.code, "MEMBER_REVOKED");

        const sessionAfterRevoke = yield* Effect.promise(() =>
          rawFetch(`http://127.0.0.1:${fixture.port}/api/team/artifacts/art_docs1/collab-session`, {
            headers: { Authorization: `Bearer ${fixture.member.token}` },
          }),
        );
        assert.equal(sessionAfterRevoke.status, 403);
        const sessionAfterRevokePayload = (yield* Effect.promise(() => sessionAfterRevoke.json())) as { code?: string };
        assert.equal(sessionAfterRevokePayload.code, "MEMBER_REVOKED");

        const wsAfterRevokeFailed = yield* Effect.promise(
          () =>
            new Promise<boolean>((resolve) => {
              const retryWs = new WebSocket(wsUrl);
              retryWs.onopen = () => {
                retryWs.close();
                resolve(false);
              };
              retryWs.onerror = () => resolve(true);
              retryWs.onclose = () => resolve(true);
            }),
        );
        assert.equal(wsAfterRevokeFailed, true, "revoked member must not open new collab websocket");
      }),
    ).pipe(Effect.provide(testLayer)),
  );

  it.live("enforces the 20 MiB upload cap via both Content-Length and streamed chunk overflow with HTTP 413", () =>
    Effect.scoped(
      Effect.gen(function* () {
        assert.equal(ARTIFACT_COLLAB_MAX_UPLOAD_BYTES, 20 * 1024 * 1024);

        let directUpstreamCalls = 0;
        const defaultCapHost = new TeamArtifactCollabHost({
          onHttp: async () => {
            directUpstreamCalls += 1;
            return {
              status: 200,
              headers: { "content-type": "application/json; charset=utf-8" },
              body: Buffer.from("{}", "utf8"),
            };
          },
        });
        const declaredOver20MiB = yield* Effect.promise(() =>
          captureCollabHostHttp(defaultCapHost, {
            artifactId: "art_docs1",
            method: "POST",
            url: "/api/team/artifacts/art_docs1/collab/_api/upload",
            headers: {
              authorization: "Bearer xtm_valid_cap_token",
              "content-type": "application/octet-stream",
              "content-length": String(ARTIFACT_COLLAB_MAX_UPLOAD_BYTES + 1),
            },
          }),
        );
        assert.equal(declaredOver20MiB.status, 413);
        assert.equal((JSON.parse(declaredOver20MiB.body) as { code?: string }).code, "COLLAB_UPLOAD_TOO_LARGE");
        assert.equal(directUpstreamCalls, 0);

        const capBytes = 64 * 1024;
        const streamCapHost = new TeamArtifactCollabHost({
          maxUploadBytes: capBytes,
          onHttp: async () => {
            directUpstreamCalls += 1;
            return {
              status: 200,
              headers: { "content-type": "application/json; charset=utf-8" },
              body: Buffer.from("{}", "utf8"),
            };
          },
        });
        const streamedOverCap = yield* Effect.promise(() =>
          captureCollabHostHttp(streamCapHost, {
            artifactId: "art_docs1",
            method: "POST",
            url: "/api/team/artifacts/art_docs1/collab/_api/upload",
            headers: {
              authorization: "Bearer xtm_valid_cap_token",
              "content-type": "application/octet-stream",
            },
            chunks: [Buffer.alloc(40 * 1024, 0x62), Buffer.alloc(40 * 1024, 0x63)],
          }),
        );
        assert.equal(streamedOverCap.status, 413);
        assert.equal((JSON.parse(streamedOverCap.body) as { code?: string }).code, "COLLAB_UPLOAD_TOO_LARGE");
        assert.equal(directUpstreamCalls, 0);

        const fs = yield* FileSystem.FileSystem;
        const dirCapped = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-collab-cap-live-" });
        const cappedFixture = yield* bootCollabFixture(dirCapped, {
          initialMode: "editor",
          maxUploadBytes: capBytes,
        });

        const exactPayload = Buffer.alloc(capBytes, 0x61);
        const withinCapRes = yield* Effect.promise(() =>
          rawFetch(`http://127.0.0.1:${cappedFixture.port}/api/team/artifacts/art_docs1/collab/_api/upload`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${cappedFixture.member.token}`,
              "Content-Type": "application/octet-stream",
            },
            body: exactPayload,
          }),
        );
        assert.equal(withinCapRes.status, 200);
        assert.equal(cappedFixture.httpCalls.length, 1);
        assert.equal(cappedFixture.httpCalls[0]?.body?.length, capBytes);

        const liveOverCap = yield* Effect.promise(() =>
          sendRawHttpRequest({
            port: cappedFixture.port,
            method: "POST",
            path: "/api/team/artifacts/art_docs1/collab/_api/upload",
            headers: {
              Authorization: `Bearer ${cappedFixture.member.token}`,
              "Content-Type": "application/octet-stream",
              "Content-Length": String(capBytes + 1),
            },
            flushOnly: true,
          }).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ECONNRESET" || error.code === "EPIPE") {
              return { status: 413, body: JSON.stringify({ code: "COLLAB_UPLOAD_TOO_LARGE" }), headers: {} };
            }
            throw error;
          }),
        );
        assert.equal(liveOverCap.status, 413);
        assert.equal((JSON.parse(liveOverCap.body) as { code?: string }).code, "COLLAB_UPLOAD_TOO_LARGE");
        assert.equal(cappedFixture.httpCalls.length, 1, "oversized upload must not reach upstream");
      }),
    ).pipe(Effect.provide(testLayer)),
  );

  it.live("enforces page artifacts as read-only sandboxes across session info, HTTP collab proxy, and WS upgrade", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-collab-page-" });
        const fixture = yield* bootCollabFixture(dir, { initialMode: "editor" });

        const hostSession = yield* Effect.promise(() =>
          fixture.svc.openArtifactCollabSession("art_page1", { channelId: CHANNEL_ID }),
        );
        assert.equal(hostSession.artifactType, "page");
        assert.equal(hostSession.collaborative, false);
        assert.equal(hostSession.pageReadOnlySandbox, true);
        assert.equal(hostSession.bridgeUrl, null);
        assert.equal(hostSession.role, "viewer");

        const memberSessionRes = yield* Effect.promise(() =>
          rawFetch(
            `http://127.0.0.1:${fixture.port}/api/team/artifacts/art_page1/collab-session?channelId=${CHANNEL_ID}`,
            { headers: { Authorization: `Bearer ${fixture.member.token}` } },
          ),
        );
        assert.equal(memberSessionRes.status, 200);
        const memberSession = (yield* Effect.promise(() => memberSessionRes.json())) as ArtifactCollabSessionInfo;
        assert.equal(memberSession.collaborative, false);
        assert.equal(memberSession.pageReadOnlySandbox, true);
        assert.equal(memberSession.bridgeUrl, null);
        assert.equal(memberSession.role, "viewer");
        assert.equal(memberSession.reason, "page_readonly_sandbox");

        const pageGet = yield* Effect.promise(() =>
          rawFetch(`http://127.0.0.1:${fixture.port}/api/team/artifacts/art_page1/collab/_api/state`, {
            headers: { Authorization: `Bearer ${fixture.member.token}` },
          }),
        );
        assert.equal(pageGet.status, 403);
        assert.equal(((yield* Effect.promise(() => pageGet.json())) as { code?: string }).code, "COLLAB_PAGE_READONLY");

        const pagePost = yield* Effect.promise(() =>
          rawFetch(`http://127.0.0.1:${fixture.port}/api/team/artifacts/art_page1/collab/_api/doc`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${fixture.member.token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ html: "<script>alert(1)</script>" }),
          }),
        );
        assert.equal(pagePost.status, 403);
        assert.equal(((yield* Effect.promise(() => pagePost.json())) as { code?: string }).code, "COLLAB_PAGE_READONLY");

        const wsRejected = yield* Effect.promise(
          () =>
            new Promise<boolean>((resolve) => {
              const ws = new WebSocket(
                `ws://127.0.0.1:${fixture.port}/api/team/artifacts/art_page1/collab/ws?token=${encodeURIComponent(fixture.member.token)}`,
              );
              ws.onopen = () => {
                ws.close();
                resolve(false);
              };
              ws.onerror = () => resolve(true);
              ws.onclose = () => resolve(true);
            }),
        );
        assert.equal(wsRejected, true, "page collab WS upgrade must be rejected with 403");
        assert.equal(fixture.httpCalls.length, 0);
        assert.equal(fixture.wsConnections.length, 0);
      }),
    ).pipe(Effect.provide(testLayer)),
  );

  it.live("coalesces relay presence/cursor bursts strictly under 240 req/min and blocks static asset traversal", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let virtualNow = 1_000_000;
        let nextHandle = 1;
        const timers = new Map<number, { readonly at: number; readonly fn: () => void }>();
        const sentBatches: Array<{ readonly at: number; readonly path: string; readonly payload: string }> = [];

        const throttler = new RelayPresenceThrottler({
          windowMs: 350,
          maxPerMinute: COLLAB_RELAY_PRESENCE_BUDGET_PER_MINUTE,
          now: () => virtualNow,
          setTimer: (fn, ms) => {
            const id = nextHandle++;
            timers.set(id, { at: virtualNow + ms, fn });
            return id;
          },
          clearTimer: (handle) => {
            timers.delete(handle as number);
          },
          send: ({ path, body }) => {
            sentBatches.push({ at: virtualNow, path, payload: body.toString("utf8") });
          },
        });

        const advanceTo = (targetMs: number) => {
          while (true) {
            let earliestId: number | null = null;
            let earliestAt = Infinity;
            for (const [id, entry] of timers.entries()) {
              if (entry.at <= targetMs && entry.at < earliestAt) {
                earliestAt = entry.at;
                earliestId = id;
              }
            }
            if (earliestId === null) break;
            const entry = timers.get(earliestId)!;
            timers.delete(earliestId);
            virtualNow = entry.at;
            entry.fn();
          }
          virtualNow = targetMs;
        };

        const startAt = virtualNow;
        for (let i = 0; i < 500; i += 1) {
          const targetPath = i % 2 === 0 ? "/_api/presence" : "/_api/room/emit";
          throttler.submit(targetPath, Buffer.from(JSON.stringify({ seq: i }), "utf8"));
          advanceTo(startAt + (i + 1) * 110);
        }
        advanceTo(startAt + 59_500);
        throttler.close();

        assert.ok(sentBatches.length > 0, "throttler must flush coalesced presence payloads");
        assert.ok(
          sentBatches.length <= COLLAB_RELAY_PRESENCE_BUDGET_PER_MINUTE,
          `expected <= ${COLLAB_RELAY_PRESENCE_BUDGET_PER_MINUTE} sends/min, got ${sentBatches.length}`,
        );
        assert.ok(
          sentBatches.length < COLLAB_RELAY_RATE_LIMIT_PER_MINUTE,
          `expected strictly < ${COLLAB_RELAY_RATE_LIMIT_PER_MINUTE} sends/min, got ${sentBatches.length}`,
        );

        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-collab-bridge-relay-" });
        const assetsRoot = join(dir, "static-assets");
        mkdirSync(join(assetsRoot, "editors"), { recursive: true });
        writeFileSync(join(assetsRoot, "editors", "docs.js"), "console.log('docs-editor');", "utf8");
        const outsideSecret = join(dir, "secret.txt");
        writeFileSync(outsideSecret, "TOP_SECRET_VALUE", "utf8");
        symlinkSync(outsideSecret, join(assetsRoot, "editors", "escape-link.js"));

        const forwardedRequests: Array<{
          readonly method: string;
          readonly path: string;
          readonly headers: Record<string, string>;
          readonly bodyText: string;
        }> = [];

        const bridge = new MemberArtifactCollabBridge({
          staticAssetsDir: assetsRoot,
          presenceWindowMs: 40,
          presenceMaxPerMinute: COLLAB_RELAY_PRESENCE_BUDGET_PER_MINUTE,
          forwarder: {
            transport: () => "relay",
            forwardHttp: async (input) => {
              forwardedRequests.push({
                method: input.method,
                path: input.path,
                headers: input.headers,
                bodyText: input.body ? input.body.toString("utf8") : "",
              });
              return {
                status: 200,
                headers: { "content-type": "application/json; charset=utf-8" },
                body: Buffer.from(JSON.stringify({ ok: true }), "utf8"),
              };
            },
          },
        });
        yield* Effect.addFinalizer(() => Effect.promise(() => bridge.close()));
        const bridgePort = yield* Effect.promise(() => bridge.start());
        const bridgeBase = `http://127.0.0.1:${bridgePort}`;

        for (let i = 0; i < 20; i += 1) {
          const presenceRes = yield* Effect.promise(() =>
            rawFetch(`${bridgeBase}/_api/presence`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ cursor: i }),
            }),
          );
          assert.equal(presenceRes.status, 202);

          const emitRes = yield* Effect.promise(() =>
            rawFetch(`${bridgeBase}/_api/room/emit`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ event: i }),
            }),
          );
          assert.equal(emitRes.status, 202);
        }

        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 120)));

        const presenceForwarded = forwardedRequests.filter((req) => req.path === "/_api/presence");
        const emitForwarded = forwardedRequests.filter((req) => req.path === "/_api/room/emit");
        assert.ok(presenceForwarded.length >= 1 && presenceForwarded.length <= 3);
        assert.ok(emitForwarded.length >= 1 && emitForwarded.length <= 3);
        assert.equal(presenceForwarded[presenceForwarded.length - 1]?.bodyText, JSON.stringify({ cursor: 19 }));
        assert.equal(emitForwarded[emitForwarded.length - 1]?.bodyText, JSON.stringify({ event: 19 }));
        assert.ok(forwardedRequests.length < COLLAB_RELAY_RATE_LIMIT_PER_MINUTE);

        const normalForward = yield* Effect.promise(() =>
          rawFetch(`${bridgeBase}/docs/art_docs1/`, {
            headers: {
              Authorization: "Bearer client-should-strip",
              cookie: "secret=1",
            },
          }),
        );
        assert.equal(normalForward.status, 200);
        const normalCall = forwardedRequests.find((req) => req.path === "/docs/art_docs1/");
        assert.ok(normalCall !== undefined);
        assert.equal(normalCall.headers["authorization"], undefined);
        assert.equal(normalCall.headers["cookie"], undefined);

        const validAsset = yield* Effect.promise(() => rawFetch(`${bridgeBase}/_open-artifacts/editors/docs.js`));
        assert.equal(validAsset.status, 200);
        assert.equal(validAsset.headers.get("x-content-type-options"), "nosniff");
        assert.equal(yield* Effect.promise(() => validAsset.text()), "console.log('docs-editor');");

        const traversalPaths = [
          "/_open-artifacts/../secret.txt",
          "/_open-artifacts/%2e%2e/secret.txt",
          "/_open-artifacts/editors/../../secret.txt",
          "/_open-artifacts/editors/escape-link.js",
        ];
        for (const badPath of traversalPaths) {
          const badRes = yield* Effect.promise(() =>
            sendRawHttpRequest({
              port: bridgePort,
              method: "GET",
              path: badPath,
            }),
          );
          assert.equal(badRes.status, 404, `static traversal ${badPath} must return 404`);
          assert.ok(!badRes.body.includes("TOP_SECRET_VALUE"), `static traversal ${badPath} must not leak outside file`);
        }
      }),
    ).pipe(Effect.provide(testLayer)),
  );
});
