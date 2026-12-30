import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { OPEN_ARTIFACTS_BUILTIN_TYPES } from "@t3tools/shared/xtworkArtifacts";
import type { ArtifactRecord } from "@t3tools/shared/xtworkArtifacts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { HttpBody, HttpClient, HttpRouter, HttpServerRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import { packRuntime, stopDaemon } from "../vendor/open-artifacts/harness-kit.mjs";
import { startFakeDaemon } from "../vendor/open-artifacts/testing.mjs";
import { makeService, type ArtifactsService } from "./artifactsService.ts";
import { route, serveArtifacts, XtworkArtifacts } from "./artifactsRoutes.ts";

const testLayer = NodeServices.layer;

const makeFakeAuth = (subject: string, scopes: ReadonlyArray<string>) =>
  Layer.succeed(EnvironmentAuth, {
    authenticateHttpRequest: () =>
      Effect.succeed({
        sessionId: "sess-art-1",
        subject,
        scopes,
        method: "bearer-session-token",
        role: "owner",
        client: {},
        expiresAt: "2026-12-31T23:59:59.000Z",
      }),
  } as unknown as Context.Service.Shape<typeof EnvironmentAuth>);

const invokeRoute = Effect.fnUntraced(function* (
  service: ArtifactsService,
  options: {
    readonly method: "GET" | "POST";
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
  const rawResponse = yield* serveArtifacts(service).pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, serverReq),
    Effect.provide(authLayer),
  );
  const body =
    rawResponse.body._tag === "Uint8Array"
      ? (JSON.parse(new TextDecoder().decode(rawResponse.body.body)) as Record<string, unknown>)
      : null;
  return { status: rawResponse.status, headers: rawResponse.headers, body, rawResponse };
});

const fakeHostDeclaration = {
  harness: "xtwork",
  title: "小瞳 Work",
  types: {
    builtins: [...OPEN_ARTIFACTS_BUILTIN_TYPES],
    thirdParty: "scriptless" as const,
    local: false,
  },
  marketplaces: { default: [], userAdded: false },
};

const bootService = Effect.fnUntraced(function* (
  dir: string,
  fakeOptions?: { readonly onToolCall?: (name: string, args: Record<string, unknown>) => unknown },
) {
  const home = `${dir}/oa-home`;
  const fake = yield* Effect.acquireRelease(
    Effect.promise(() =>
      startFakeDaemon({
        home,
        host: fakeHostDeclaration,
        ...(fakeOptions?.onToolCall !== undefined
          ? {
              onToolCall: (name: string, args: Record<string, unknown>) =>
                (fakeOptions.onToolCall?.(name, args) ?? {
                  content: [{ type: "text", text: "ok" }],
                }) as { content: Array<{ type: string; text?: string }>; isError?: boolean; structuredContent?: Record<string, unknown> },
            }
          : {}),
      }),
    ),
    (daemon) => Effect.promise(() => daemon.close()),
  );
  const service = yield* Effect.acquireRelease(
    makeService({ stateDir: dir, homeDir: home, serverOrigin: "http://127.0.0.1:3999" }),
    (s) => s.dispose(),
  );
  return { fake, service };
});

const makeRecord = (artifactId: string, threadId: string): ArtifactRecord => ({
  artifactId,
  artifactUrl: `open-artifacts://artifact/${artifactId}`,
  artifactType: "docs",
  title: `文档 ${artifactId}`,
  rootPath: "/data/artifacts/x",
  workspaceRoot: "/tmp/ws",
  projectId: null,
  threadId,
  runId: "run-1",
  messageId: null,
  teamChannelId: null,
  teamMessageId: null,
  leaderTaskId: null,
  discussionGroupId: null,
  sourceMode: "native_tool",
  validationStatus: "pending",
  validationSummary: null,
  viewUrl: null,
  thumbnailUrl: null,
  createdAt: 1000,
  updatedAt: 1000,
});

it.layer(testLayer)("artifactsRoutes", (it) => {
  it.effect("enforces bearer auth (401) and operator scope for writes (403)", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-art-route-auth-" });
      const { service } = yield* bootService(dir);

      const noToken = yield* invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/artifacts/list",
      });
      expect(noToken.status).toBe(401);

      const cookieOnly = yield* invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/artifacts/list",
        cookie: "x=1"
      });
      expect(cookieOnly.status).toBe(401);

      const readerList = yield* invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/artifacts/list",
        token: "reader",
        scopes: [AuthOrchestrationReadScope],
      });
      expect(readerList.status).toBe(200);

      const readerWrite = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/artifacts/settings",
        token: "reader",
        scopes: [AuthOrchestrationReadScope],
        body: { enforcementMode: "strict" },
      });
      expect(readerWrite.status).toBe(403);

      const operatorWrite = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/artifacts/settings",
        token: "desktop",
        body: { enforcementMode: "strict" },
      });
      expect(operatorWrite.status).toBe(200);

      const foreignSubject = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/artifacts/settings",
        token: "mcp-client",
        subject: "mcp-client:ext",
        body: { enforcementMode: "balanced" },
      });
      expect(foreignSubject.status).toBe(403);
    }).pipe(Effect.scoped),
  );

  it.effect("lists artifacts with thread and run filters", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-art-route-list-" });
      const { service } = yield* bootService(dir);

      yield* service.recordArtifact(makeRecord("art_a1", "thread-1"));
      yield* service.recordArtifact(makeRecord("art_a2", "thread-2"));

      const all = yield* invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/artifacts/list",
        token: "desktop",
      });
      expect(all.status).toBe(200);
      const artifacts = (all.body as { artifacts: Array<{ artifactId: string }> }).artifacts;
      expect(artifacts.map((entry) => entry.artifactId).sort()).toEqual(["art_a1", "art_a2"]);

      const filtered = yield* invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/artifacts/list?threadId=thread-1",
        token: "desktop",
      });
      const filteredArtifacts = (filtered.body as { artifacts: Array<{ artifactId: string }> }).artifacts;
      expect(filteredArtifacts.map((entry) => entry.artifactId)).toEqual(["art_a1"]);

      const filteredByRun = yield* invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/artifacts/list?runId=run-1",
        token: "desktop",
      });
      expect((filteredByRun.body as { artifacts: unknown[] }).artifacts.length).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect("serves settings status and validates storage path updates", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-art-route-settings-" });
      const { service } = yield* bootService(dir);

      const statusRes = yield* invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/artifacts/settings",
        token: "desktop",
      });
      expect(statusRes.status).toBe(200);
      const statusBody = statusRes.body as {
        platform: string;
        daemonConnected: boolean;
        builtinTypes: readonly string[];
        effectiveRoot: string;
        config: { enforcementMode: string };
      };
      expect(statusBody.daemonConnected).toBe(true);
      expect(statusBody.builtinTypes).toEqual(OPEN_ARTIFACTS_BUILTIN_TYPES);
      expect(statusBody.effectiveRoot.length).toBeGreaterThan(0);
      expect(statusBody.config.enforcementMode).toBe("balanced");

      const badUpdate = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/artifacts/settings",
        token: "desktop",
        body: { customRootDir: "/usr/evil" },
      });
      expect(badUpdate.status).toBe(400);

      const badEnum = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/artifacts/settings",
        token: "desktop",
        body: { enforcementMode: "always" },
      });
      expect(badEnum.status).toBe(400);

      const customBaseDir = yield* fs.makeTempDirectoryScoped({
        ...(process.platform === "win32" ? {} : { directory: "/tmp" }),
        prefix: "xtwork-art-route-custom-",
      });
      const customRoot = `${customBaseDir}/custom`;
      const goodUpdate = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/artifacts/settings",
        token: "desktop",
        body: { customRootDir: customRoot, enforcementMode: "strict" },
      });
      expect(goodUpdate.status).toBe(200);
      const updatedBody = goodUpdate.body as {
        config: { customRootDir: string; enforcementMode: string };
        effectiveRoot: string;
      };
      expect(updatedBody.config.customRootDir).toBe(customRoot);
      expect(updatedBody.config.enforcementMode).toBe("strict");
      expect(updatedBody.effectiveRoot).toBe(customRoot);
    }).pipe(Effect.scoped),
  );

  it.effect("serves item details with 404 for unknown artifacts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-art-route-item-" });
      const { service } = yield* bootService(dir);
      yield* service.recordArtifact(makeRecord("art_item1", "thread-1"));

      const found = yield* invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/artifacts/item/art_item1",
        token: "desktop",
      });
      expect(found.status).toBe(200);
      const foundBody = found.body as { artifact: { artifactId: string; title: string } };
      expect(foundBody.artifact.artifactId).toBe("art_item1");
      expect(foundBody.artifact.title).toBe("文档 art_item1");

      const missing = yield* invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/artifacts/item/art_missing",
        token: "desktop",
      });
      expect(missing.status).toBe(404);
    }).pipe(Effect.scoped),
  );

  it.effect("exports artifacts through the daemon and validates inputs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-art-route-export-" });
      const { fake, service } = yield* bootService(dir);
      yield* service.recordArtifact(makeRecord("art_exp1", "thread-1"));

      const missingFormat = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/artifacts/item/art_exp1/export",
        token: "desktop",
        body: {},
      });
      expect(missingFormat.status).toBe(400);

      const exported = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/artifacts/item/art_exp1/export",
        token: "desktop",
        body: { format: "pdf" },
      });
      expect(exported.status).toBe(200);
      expect((exported.body as { ok: boolean }).ok).toBe(true);
      const exportCalls = fake.calls.filter((call) => {
        if (call.method !== "tools.call") return false;
        const params = call.params as { arguments?: { action?: string; format?: string } };
        return params.arguments?.action === "export" && params.arguments?.format === "pdf";
      });
      expect(exportCalls).toHaveLength(1);

      const missingArtifact = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/artifacts/item/art_missing/export",
        token: "desktop",
        body: { format: "pdf" },
      });
      expect(missingArtifact.status).toBe(404);
    }).pipe(Effect.scoped),
  );

  it.effect("opens artifacts and returns the view url", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-art-route-open-" });
      const openCalls: string[] = [];
      const home = `${dir}/oa-home`;
      yield* Effect.acquireRelease(
        Effect.promise(() => startFakeDaemon({ home, host: fakeHostDeclaration })),
        (daemon) => Effect.promise(() => daemon.close()),
      );
      const service = yield* Effect.acquireRelease(
        makeService({
          stateDir: dir,
          homeDir: home,
          serverOrigin: "http://127.0.0.1:3999",
          harnessFactory: async (harnessOptions) => {
            const mod = await import("../vendor/open-artifacts/harness-kit.mjs");
            const inner = await mod.createHarness(
              harnessOptions as unknown as Parameters<typeof mod.createHarness>[0],
            );
            return {
              ...inner,
              open: async (url: string, opts?: unknown) => {
                openCalls.push(url);
                return inner.open(url, opts as Parameters<typeof inner.open>[1]);
              },
            };
          },
        }),
        (s) => s.dispose(),
      );
      yield* service.recordArtifact(makeRecord("art_open1", "thread-1"));

      const noInput = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/artifacts/open",
        token: "desktop",
        body: {},
      });
      expect(noInput.status).toBe(400);

      const opened = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/artifacts/open",
        token: "desktop",
        body: { artifactId: "art_open1" },
      });
      expect(opened.status).toBe(200);
      const openedBody = opened.body as { opened: boolean; viewUrl: string | null };
      expect(openedBody.viewUrl).not.toBeNull();

      const missing = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/artifacts/open",
        token: "desktop",
        body: { artifactId: "art_missing" },
      });
      expect(missing.status).toBe(404);

      const openCountBeforeInvalid = openCalls.length;
      const invalidUrls = [
        "http://evil.example/a1",
        "https://evil.example/a1",
        "file:///etc/passwd",
        "javascript:alert(1)",
        "../escape",
        "open-artifacts://type/docs",
        "open-artifacts://artifact/a1/sub",
      ];
      for (const artifactUrl of invalidUrls) {
        const rejected = yield* invokeRoute(service, {
          method: "POST",
          path: "/api/xtwork/artifacts/open",
          token: "desktop",
          body: { artifactUrl },
        });
        expect(rejected.status).toBe(400);
        expect((rejected.body as { code?: string }).code).toBe("ARTIFACTS_INVALID_URL");
      }
      expect(openCalls.length).toBe(openCountBeforeInvalid);
    }).pipe(Effect.scoped),
  );

  it.effect("rejects failed publishes even when the error mentions an existing artifact", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-art-failed-" });
      const { service } = yield* bootService(workspace, {
        onToolCall: () => ({
          isError: true,
          content: [{ type: "text", text: "Already the artifact open-artifacts://artifact/art_old." }],
        }),
      });
      const post = (action: string, body: Record<string, unknown>) => invokeRoute(service, {
        method: "POST",
        path: `/api/xtwork/artifacts/${action}`,
        token: "desktop",
        body: { threadId: "failed", workspace, ...body },
      });
      const template = yield* post("create-from-template", { templateId: "builtin-docs-report" });
      expect(template.status).toBe(502);
      const wrap = yield* post("wrap", { text: "Report", explicitArtifactRequest: true });
      expect(wrap.status).toBe(502);
      expect(wrap.body?.code).toBe("ARTIFACTS_WRAP_PUBLISH_FAILED");
      expect(yield* service.listArtifacts()).toEqual([]);
      const exempt = yield* post("wrap", { text: "ok" });
      expect(exempt.status).toBe(200);
      expect(exempt.body?.artifact).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("returns the indexed artifacts over HTTP with the packed 0.40.4 daemon", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sql = yield* SqlClient.SqlClient;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-art-packed-" });
      const home = path.join(dir, "home");
      const workspace = path.join(dir, "workspace");
      yield* fs.makeDirectory(workspace);
      const runtime = packRuntime({
        from: path.resolve(import.meta.dirname, "../../../../../../open-artifacts-kit/node_modules/@openartifactsai/cli"),
        to: path.join(dir, "runtime"),
        types: OPEN_ARTIFACTS_BUILTIN_TYPES,
      });
      expect(runtime.version).toBe("0.40.4");
      yield* Effect.addFinalizer(() => Effect.promise(() => stopDaemon({ home })));
      const service = yield* Effect.acquireRelease(
        makeService({ stateDir: dir, homeDir: home, runtimeDir: runtime.dir, sql }),
        (service) => service.dispose(),
      );
      yield* service.updateSettings({ customRootDir: path.join(workspace, "artifacts") });
      const server = yield* Layer.build(
        HttpRouter.serve(route, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.provide(Layer.succeed(XtworkArtifacts, service)),
          Layer.provide(makeFakeAuth("desktop-bootstrap", [AuthOrchestrationOperateScope])),
          Layer.provideMerge(NodeHttpServer.layerTest),
        ),
      );
      const client = Context.get(server, HttpClient.HttpClient);
      const post = Effect.fnUntraced(function* (action: string, body: Record<string, unknown>) {
        const response = yield* client.post(`/api/xtwork/artifacts/${action}`, {
          headers: { authorization: "Bearer desktop" },
          body: HttpBody.jsonUnsafe({ threadId: "packed", workspace, ...body }),
        });
        const payload: unknown = yield* response.json;
        return { status: response.status, body: payload as { artifact: ArtifactRecord } };
      });
      const template = { templateId: "builtin-slides-deck", title: "Quarterly" };
      const results = yield* Effect.all([
        post("create-from-template", template),
        post("create-from-template", template),
        post("wrap", { text: "# Report\n\nWrapped text", explicitArtifactRequest: true, runId: "run-wrap" }),
      ], { concurrency: "unbounded" });
      const deck = { status: 200, body: { artifact: { artifactType: "slides", title: "Quarterly" } } };
      expect(results).toMatchObject([
        deck,
        deck,
        { status: 200, body: { artifact: { artifactType: "docs", sourceMode: "auto_wrapped", runId: "run-wrap" } } },
      ]);
      const artifacts = results.map((result) => result.body.artifact);
      expect(new Set(artifacts.map((artifact) => artifact.artifactId)).size).toBe(3);
      const rows = yield* sql`SELECT artifact_id, artifact_url, artifact_type, title, thread_id, run_id,
        source_mode, root_path FROM xtwork_artifacts WHERE deleted_at IS NULL`;
      expect(rows).toHaveLength(artifacts.length);
      for (const artifact of artifacts) {
        expect(artifact.artifactId).toMatch(/^art_[A-Za-z0-9_-]+$/u);
        expect(artifact.artifactUrl).toBe(`open-artifacts://artifact/${artifact.artifactId}`);
        expect(rows).toContainEqual({
          artifact_id: artifact.artifactId,
          artifact_url: artifact.artifactUrl,
          artifact_type: artifact.artifactType,
          title: artifact.title,
          thread_id: "packed",
          run_id: artifact.runId ?? null,
          source_mode: artifact.sourceMode,
          root_path: artifact.rootPath,
        });
        expect(yield* fs.exists(artifact.rootPath)).toBe(true);
      }
      const wrapped = results[2].body.artifact;
      const exported = yield* service.callTool("Artifact", {
        action: "call", url: wrapped.artifactUrl, name: "export", args: { format: "markdown" },
      }, { threadId: "packed", workspace });
      expect(exported.structuredContent?.markdown).toContain("Wrapped text");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })), Effect.scoped),
    30_000,
  );

  it.effect("wraps structured markdown output into a managed artifact", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-art-route-wrap-" });
      const { service } = yield* bootService(dir, {
        onToolCall: (name, args) => {
          if (name === "Artifact" && args.action === "publish") {
            return {
              content: [{ type: "text", text: "published" }],
              structuredContent: {
                url: "open-artifacts://artifact/art_wrap1",
                id: "art_wrap1",
              },
            };
          }
          return { content: [{ type: "text", text: "ok" }] };
        },
      });
      yield* service.attachSession({ threadId: "thread-wrap-1", workspace: "/tmp/ws-wrap" });

      const longMarkdown = `${"# 方案对比\n\n## 背景\n\n内容内容内容\n\n## 结论\n\n更多内容\n\n| 列1 | 列2 |\n| --- | --- |\n| a | b |\n\n"}${"填充文本".repeat(400)}`;

      const missingInput = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/artifacts/wrap",
        token: "desktop",
        body: { workspace: "/tmp/ws-wrap", text: longMarkdown },
      });
      expect(missingInput.status).toBe(400);

      const wrapped = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/artifacts/wrap",
        token: "desktop",
        body: {
          threadId: "thread-wrap-1",
          workspace: "/tmp/ws-wrap",
          text: longMarkdown,
          isDiscussionSummary: true,
        },
      });
      expect(wrapped.status).toBe(200);
      const wrappedBody = wrapped.body as {
        artifact: { artifactId: string; artifactUrl: string; sourceMode: string } | null;
      };
      expect(wrappedBody.artifact).not.toBeNull();
      expect(wrappedBody.artifact?.artifactUrl.startsWith("open-artifacts://artifact/")).toBe(true);
      expect(wrappedBody.artifact?.sourceMode).toBe("auto_wrapped");

      const workspaceDir = `${dir}/ws-wrap`;
      const outsideDir = `${dir}/outside-wrap`;
      yield* fs.makeDirectory(workspaceDir, { recursive: true });
      yield* fs.makeDirectory(outsideDir, { recursive: true });
      yield* fs.writeFileString(`${outsideDir}/secret.html`, "<html>secret</html>");
      yield* fs.symlink(`${outsideDir}/secret.html`, `${workspaceDir}/link.html`);

      const badWorkspace = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/artifacts/wrap",
        token: "desktop",
        body: {
          threadId: "thread-wrap-1",
          workspace: "relative/workspace",
          text: longMarkdown,
        },
      });
      expect(badWorkspace.status).toBe(400);

      for (const escapedPath of ["/etc/report.html", "../outside-wrap/secret.html", `${workspaceDir}/link.html`, "//server/share/report.html"]) {
        const badFile = yield* invokeRoute(service, {
          method: "POST",
          path: "/api/xtwork/artifacts/wrap",
          token: "desktop",
          body: {
            threadId: "thread-wrap-1",
            workspace: workspaceDir,
            text: "",
            writtenFiles: [escapedPath],
          },
        });
        expect(badFile.status).toBe(400);
        expect((badFile.body as { code?: string }).code).toBe("ARTIFACTS_INVALID_PATH");
      }
    }).pipe(Effect.scoped),
  );

  it.effect("streams SSE events for artifact updates", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-art-route-sse-" });
      const { service } = yield* bootService(dir);

      const sseRes = yield* invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/artifacts/events",
        token: "desktop",
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers["content-type"]).toContain("text/event-stream");
      expect(sseRes.headers["cache-control"]).toContain("no-cache");
      expect(sseRes.rawResponse.body._tag).toBe("Stream");
      if (sseRes.rawResponse.body._tag === "Stream") {
        const chunksFiber = yield* sseRes.rawResponse.body.stream.pipe(
          Stream.decodeText(),
          Stream.take(2),
          Stream.runCollect,
          Effect.orDie,
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;
        yield* service.recordArtifact(makeRecord("art_sse1", "thread-1"));
        const chunks = [...(yield* Fiber.join(chunksFiber))];
        expect(chunks[0]).toBe(": connected\n\n");
        expect(chunks[1]).toContain("artifact_upserted");
        expect(chunks[1]).toContain("art_sse1");
      }
    }).pipe(Effect.scoped),
  );
});
