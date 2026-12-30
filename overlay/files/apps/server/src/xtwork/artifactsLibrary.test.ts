// @effect-diagnostics nodeBuiltinImport:off globalDateInEffect:off
import * as fs from "node:fs";
import * as nodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts";
import {
  OPEN_ARTIFACTS_BUILTIN_TYPES,
  type ArtifactDoctorReport,
  type ArtifactRecord,
  type ArtifactStartSessionResponse,
} from "@t3tools/shared/xtworkArtifacts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpServerRequest } from "effect/http";
import * as Layer from "effect/Layer";

import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import { startFakeDaemon } from "../vendor/open-artifacts/testing.mjs";
import {
  ARTIFACTS_MANIFEST_FILE_NAME,
  artifactTypesCoveredByTemplates,
  createArtifactFromTemplate,
  exportArtifactsToDirectory,
  importArtifactsFromDirectory,
  listArtifactTemplates,
  type ArtifactsLibraryServiceLike,
} from "./artifactsLibrary.ts";
import { serveArtifacts } from "./artifactsRoutes.ts";
import { ArtifactsServiceError, makeService, type ArtifactsService } from "./artifactsService.ts";

const testLayer = NodeServices.layer;

const makeFakeAuth = (subject: string, scopes: ReadonlyArray<string>) =>
  Layer.succeed(EnvironmentAuth, {
    authenticateHttpRequest: () =>
      Effect.succeed({
        sessionId: "sess-lib-1",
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
  return { status: rawResponse.status, headers: rawResponse.headers, body };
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
  fakeOptions?: {
    readonly onToolCall?: (name: string, args: Record<string, unknown>) => unknown;
  },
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
                }) as {
                  content: Array<{ type: string; text?: string }>;
                  isError?: boolean;
                  structuredContent?: Record<string, unknown>;
                },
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

function makeRecord(
  overrides: Partial<ArtifactRecord> & { readonly artifactId: string },
): ArtifactRecord {
  return {
    artifactUrl: `open-artifacts://artifact/${overrides.artifactId}`,
    artifactType: "docs",
    title: `作品 ${overrides.artifactId}`,
    rootPath: "/tmp/artifact-placeholder",
    workspaceRoot: "/tmp/ws",
    projectId: null,
    threadId: "thread-1",
    runId: "run-1",
    messageId: null,
    teamChannelId: null,
    teamMessageId: null,
    leaderTaskId: null,
    discussionGroupId: null,
    sourceMode: "native_tool",
    validationStatus: "passed",
    validationSummary: null,
    viewUrl: null,
    thumbnailUrl: null,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

it.layer(testLayer)("artifactsLibrary and Phase 3 routes", (it) => {
  it.effect("rejects invalid export-dir and import-dir paths (UNC, traversal, relative, null byte, system dirs, roots)", () =>
    Effect.gen(function* () {
      const fileSys = yield* FileSystem.FileSystem;
      const dir = yield* fileSys.makeTempDirectoryScoped({ prefix: "xtwork-art-lib-path-" });
      const { service } = yield* bootService(dir);

      const posixInvalidPaths = [
        "\\\\server\\share\\x",
        "//server/share/x",
        "/tmp/../etc/x",
        "relative/path",
        "/tmp/bad\u0000dir",
        "/etc/x",
        "/usr/local/x",
        "/",
      ];
      for (const badPath of posixInvalidPaths) {
        const exportErr = yield* exportArtifactsToDirectory(service, {
          targetDir: badPath,
          platform: "darwin",
        }).pipe(Effect.flip);
        expect(exportErr.status, `export reject ${badPath}`).toBe(400);
        expect(exportErr.code).toBe("ARTIFACTS_INVALID_PATH");

        const importErr = yield* importArtifactsFromDirectory(service, {
          sourceDir: badPath,
          platform: "darwin",
        }).pipe(Effect.flip);
        expect(importErr.status, `import reject ${badPath}`).toBe(400);
        expect(importErr.code).toBe("ARTIFACTS_INVALID_PATH");
      }

      const windowsInvalidPaths = [
        "\\\\server\\share\\x",
        "//server/share/x",
        "C:\\Windows\\x",
        "C:\\Program Files\\x",
        "C:\\",
        "D:\\",
        "D:\\a\\..\\b",
        "relative\\dir",
      ];
      for (const badPath of windowsInvalidPaths) {
        const exportErr = yield* exportArtifactsToDirectory(service, {
          targetDir: badPath,
          platform: "win32",
        }).pipe(Effect.flip);
        expect(exportErr.status, `win32 export reject ${badPath}`).toBe(400);
        expect(exportErr.code).toBe("ARTIFACTS_INVALID_PATH");

        const importErr = yield* importArtifactsFromDirectory(service, {
          sourceDir: badPath,
          platform: "win32",
        }).pipe(Effect.flip);
        expect(importErr.status, `win32 import reject ${badPath}`).toBe(400);
        expect(importErr.code).toBe("ARTIFACTS_INVALID_PATH");
      }
    }).pipe(Effect.scoped),
  );

  it.effect("rejects escaping symlinks on import-dir and skips escaping symlinks safely on export-dir", () =>
    Effect.gen(function* () {
      const fileSys = yield* FileSystem.FileSystem;
      const dir = yield* fileSys.makeTempDirectoryScoped({
        ...(process.platform === "win32" ? {} : { directory: "/tmp" }),
        prefix: "xtwork-art-lib-symlink-",
      });
      const { service } = yield* bootService(dir);

      const outsideDir = nodePath.join(dir, "outside-secret");
      const artifactRoot = nodePath.join(dir, "art-with-symlink");
      const safeArtifactRoot = nodePath.join(dir, "art-safe");
      const exportTarget = nodePath.join(dir, "exported");
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.mkdirSync(nodePath.join(artifactRoot, "doc"), { recursive: true });
      fs.mkdirSync(nodePath.join(safeArtifactRoot, "doc"), { recursive: true });
      fs.writeFileSync(nodePath.join(outsideDir, "secret.txt"), "top-secret");
      fs.writeFileSync(nodePath.join(artifactRoot, "doc", "doc.json"), '{"title":"escaped"}');
      fs.symlinkSync(
        nodePath.join(outsideDir, "secret.txt"),
        nodePath.join(artifactRoot, "doc", "leak.txt"),
      );
      fs.writeFileSync(nodePath.join(safeArtifactRoot, "doc", "doc.json"), '{"title":"safe"}');

      yield* service.recordArtifact(
        makeRecord({
          artifactId: "art_escaped",
          title: "越界作品",
          rootPath: artifactRoot,
        }),
      );
      yield* service.recordArtifact(
        makeRecord({
          artifactId: "art_safe",
          title: "安全作品",
          rootPath: safeArtifactRoot,
        }),
      );

      const exported = yield* exportArtifactsToDirectory(service, {
        targetDir: exportTarget,
      });
      expect(exported.ok).toBe(true);
      expect(exported.artifactIds).toEqual(["art_safe"]);
      expect(exported.skipped).toContain("art_escaped");

      const importSource = nodePath.join(dir, "import-src-escape");
      const maliciousEntry = nodePath.join(importSource, "malicious-doc");
      fs.mkdirSync(nodePath.join(maliciousEntry, "doc"), { recursive: true });
      fs.writeFileSync(nodePath.join(maliciousEntry, "doc", "doc.json"), '{"title":"bad"}');
      fs.symlinkSync(
        nodePath.join(outsideDir, "secret.txt"),
        nodePath.join(maliciousEntry, "doc", "escape-link.txt"),
      );

      const importErr = yield* importArtifactsFromDirectory(service, {
        sourceDir: importSource,
      }).pipe(Effect.flip);
      expect(importErr.status).toBe(400);
      expect(importErr.code).toBe("ARTIFACTS_SYMLINK_ESCAPE");
    }).pipe(Effect.scoped),
  );

  it.effect("round-trips export -> manifest -> import into another service", () =>
    Effect.gen(function* () {
      const fileSys = yield* FileSystem.FileSystem;
      const dirA = yield* fileSys.makeTempDirectoryScoped({
        ...(process.platform === "win32" ? {} : { directory: "/tmp" }),
        prefix: "xtwork-art-lib-rt-a-",
      });
      const dirB = yield* fileSys.makeTempDirectoryScoped({
        ...(process.platform === "win32" ? {} : { directory: "/tmp" }),
        prefix: "xtwork-art-lib-rt-b-",
      });
      const { service: serviceA } = yield* bootService(dirA);
      const { service: serviceB } = yield* bootService(dirB);

      const sourceDocDir = nodePath.join(dirA, "src-doc");
      const sourceSlidesDir = nodePath.join(dirA, "src-slides");
      fs.mkdirSync(nodePath.join(sourceDocDir, "doc"), { recursive: true });
      fs.mkdirSync(nodePath.join(sourceSlidesDir, "project"), { recursive: true });
      fs.writeFileSync(nodePath.join(sourceDocDir, "doc", "doc.json"), '{"content":"hello"}');
      fs.writeFileSync(nodePath.join(sourceSlidesDir, "project", "deck.json"), '{"slides":[]}');

      yield* serviceA.recordArtifact(
        makeRecord({
          artifactId: "art_rt_doc",
          artifactType: "docs",
          title: "季度复盘",
          rootPath: sourceDocDir,
          validationStatus: "passed",
        }),
      );
      yield* serviceA.recordArtifact(
        makeRecord({
          artifactId: "art_rt_slides",
          artifactType: "slides",
          title: "产品发布会",
          rootPath: sourceSlidesDir,
          validationStatus: "warning",
        }),
      );

      const transferDir = nodePath.join(dirA, "bundle-export");
      const exported = yield* exportArtifactsToDirectory(serviceA, {
        targetDir: transferDir,
      });
      expect(exported.ok).toBe(true);
      expect(exported.direction).toBe("export");
      expect(exported.count).toBe(2);
      expect([...exported.artifactIds].sort()).toEqual(["art_rt_doc", "art_rt_slides"]);

      const manifestPath = nodePath.join(exported.targetDir, ARTIFACTS_MANIFEST_FILE_NAME);
      expect(fs.existsSync(manifestPath)).toBe(true);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
        version: number;
        kind: string;
        artifacts: Array<{ artifactId: string; artifactType: string }>;
      };
      expect(manifest.version).toBe(1);
      expect(manifest.kind).toBe("xtwork-artifacts-manifest");
      expect(manifest.artifacts).toHaveLength(2);

      const workspaceB = nodePath.join(dirB, "workspace-b");
      fs.mkdirSync(workspaceB, { recursive: true });
      const imported = yield* importArtifactsFromDirectory(serviceB, {
        sourceDir: exported.targetDir,
        threadId: "thread-import-b",
        workspace: workspaceB,
        projectId: "proj-b",
      });
      expect(imported.ok).toBe(true);
      expect(imported.direction).toBe("import");
      expect(imported.count).toBe(2);
      expect([...imported.artifactIds].sort()).toEqual(["art_rt_doc", "art_rt_slides"]);

      const listedB = yield* serviceB.listArtifacts({ threadId: "thread-import-b" });
      expect(listedB).toHaveLength(2);
      const importedDoc = listedB.find((item) => item.artifactId === "art_rt_doc");
      expect(importedDoc?.title).toBe("季度复盘");
      expect(importedDoc?.artifactType).toBe("docs");
      expect(importedDoc?.projectId).toBe("proj-b");
      expect(
        fs.existsSync(nodePath.join(importedDoc?.rootPath ?? "", "doc", "doc.json")),
      ).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("lists all 9 builtin template types, merges installed templates, and creates from template", () =>
    Effect.gen(function* () {
      const fileSys = yield* FileSystem.FileSystem;
      const dir = yield* fileSys.makeTempDirectoryScoped({ prefix: "xtwork-art-lib-tpl-" });
      const { service } = yield* bootService(dir, {
        onToolCall: (name, args) => {
          if (name === "Artifact" && args.action === "publish") {
            return {
              content: [{ type: "text", text: "created" }],
              structuredContent: {
                id: "art_from_tpl_1",
                url: "open-artifacts://artifact/art_from_tpl_1",
              },
            };
          }
          return { content: [{ type: "text", text: "ok" }] };
        },
      });

      const extendedService: ArtifactsLibraryServiceLike = {
        ...service,
        listInstalledTemplates: () =>
          Effect.succeed([
            {
              id: "installed-custom-sheet",
              name: "财务预算表",
              description: "自定义已安装表格模板",
              artifactType: "sheets",
              category: "财务",
              version: "1.0.0",
            },
          ]),
      };

      const allTemplates = yield* listArtifactTemplates(extendedService);
      expect(artifactTypesCoveredByTemplates(allTemplates)).toEqual(OPEN_ARTIFACTS_BUILTIN_TYPES);
      expect(allTemplates.some((tpl) => tpl.id === "installed-custom-sheet" && tpl.installed)).toBe(
        true,
      );

      const sheetsOnly = yield* listArtifactTemplates(extendedService, { artifactType: "sheets" });
      expect(sheetsOnly.every((tpl) => tpl.artifactType === "sheets")).toBe(true);
      expect(sheetsOnly.map((tpl) => tpl.id)).toContain("installed-custom-sheet");

      const searched = yield* listArtifactTemplates(extendedService, { q: "财务预算" });
      expect(searched.map((tpl) => tpl.id)).toEqual(["installed-custom-sheet"]);

      const created = yield* createArtifactFromTemplate(extendedService, {
        templateId: "builtin-slides-deck",
        title: "Q4 汇报",
        threadId: "thread-tpl-1",
        workspace: dir,
      });
      expect(created.artifact.artifactId).toBe("art_from_tpl_1");
      expect(created.artifact.artifactType).toBe("slides");
      expect(created.artifact.title).toBe("Q4 汇报");
      expect(created.prompt).toContain("open-artifacts://artifact/art_from_tpl_1");

      const stored = yield* service.getArtifact("art_from_tpl_1");
      expect(stored?.title).toBe("Q4 汇报");

      const missingErr = yield* createArtifactFromTemplate(extendedService, {
        templateId: "non-existent-template",
      }).pipe(Effect.flip);
      expect(missingErr.status).toBe(404);
      expect(missingErr.code).toBe("ARTIFACTS_TEMPLATE_NOT_FOUND");
    }).pipe(Effect.scoped),
  );

  it.effect("serves Phase 3 HTTP routes with filtering, doctor, templates, transfer, start-session, and auth", () =>
    Effect.gen(function* () {
      const fileSys = yield* FileSystem.FileSystem;
      const dir = yield* fileSys.makeTempDirectoryScoped({
        ...(process.platform === "win32" ? {} : { directory: "/tmp" }),
        prefix: "xtwork-art-lib-routes-",
      });
      const { service } = yield* bootService(dir, {
        onToolCall: (name, args) => {
          if (name === "Artifact" && args.action === "publish") {
            return {
              content: [{ type: "text", text: "created" }],
              structuredContent: {
                id: "art_route_tpl_1",
                url: "open-artifacts://artifact/art_route_tpl_1",
              },
            };
          }
          return { content: [{ type: "text", text: "ok" }] };
        },
      });

      const docDir = nodePath.join(dir, "route-doc-root");
      fs.mkdirSync(nodePath.join(docDir, "doc"), { recursive: true });
      fs.writeFileSync(nodePath.join(docDir, "doc", "doc.json"), '{"title":"Alpha"}');

      yield* service.recordArtifact(
        makeRecord({
          artifactId: "art_list_docs",
          artifactType: "docs",
          title: "Alpha 设计文档",
          rootPath: docDir,
          threadId: "thread-list-1",
        }),
      );
      yield* service.recordArtifact(
        makeRecord({
          artifactId: "art_list_motion",
          artifactType: "motion",
          title: "Beta 动效视频",
          rootPath: nodePath.join(dir, "missing-motion"),
          threadId: "thread-list-2",
        }),
      );

      const noAuthDoctor = yield* invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/artifacts/doctor",
      });
      expect(noAuthDoctor.status).toBe(401);

      const readerForbiddenExport = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/artifacts/export-dir",
        token: "reader",
        scopes: [AuthOrchestrationReadScope],
        body: { targetDir: nodePath.join(dir, "out") },
      });
      expect(readerForbiddenExport.status).toBe(403);

      const listByTypeAndQ = yield* invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/artifacts/list?artifactType=docs&q=alpha",
        token: "reader",
        scopes: [AuthOrchestrationReadScope],
      });
      expect(listByTypeAndQ.status).toBe(200);
      const filteredList = (listByTypeAndQ.body as { artifacts: ArtifactRecord[] }).artifacts;
      expect(filteredList.map((item) => item.artifactId)).toEqual(["art_list_docs"]);

      const invalidTypeList = yield* invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/artifacts/list?artifactType=unknown",
        token: "desktop",
      });
      expect(invalidTypeList.status).toBe(400);

      const doctorRes = yield* invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/artifacts/doctor",
        token: "reader",
        scopes: [AuthOrchestrationReadScope],
      });
      expect(doctorRes.status).toBe(200);
      const doctorBody = doctorRes.body as unknown as ArtifactDoctorReport;
      expect(doctorBody.daemonConnected).toBe(true);
      expect(doctorBody.bundledTypes).toEqual(OPEN_ARTIFACTS_BUILTIN_TYPES);
      expect(Array.isArray(doctorBody.checks)).toBe(true);

      const templatesRes = yield* invokeRoute(service, {
        method: "GET",
        path: "/api/xtwork/artifacts/templates?artifactType=design-system",
        token: "reader",
        scopes: [AuthOrchestrationReadScope],
      });
      expect(templatesRes.status).toBe(200);
      const templatesBody = templatesRes.body as { templates: Array<{ artifactType: string }> };
      expect(templatesBody.templates.length).toBeGreaterThan(0);
      expect(templatesBody.templates.every((tpl) => tpl.artifactType === "design-system")).toBe(
        true,
      );

      const createTplRes = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/artifacts/create-from-template",
        token: "desktop",
        body: {
          templateId: "builtin-docs-report",
          title: "路由创建文档",
          threadId: "thread-list-1",
          workspace: dir,
        },
      });
      expect(createTplRes.status).toBe(200);
      expect(
        (createTplRes.body as { artifact: { artifactId: string } }).artifact.artifactId,
      ).toBe("art_route_tpl_1");

      const uncExportRes = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/artifacts/export-dir",
        token: "desktop",
        body: { targetDir: "\\\\server\\share\\x" },
      });
      expect(uncExportRes.status).toBe(400);
      expect((uncExportRes.body as { code?: string }).code).toBe("ARTIFACTS_INVALID_PATH");

      const validExportDir = nodePath.join(dir, "route-export-ok");
      const validExportRes = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/artifacts/export-dir",
        token: "desktop",
        body: { targetDir: validExportDir, artifactIds: ["art_list_docs"] },
      });
      expect(validExportRes.status).toBe(200);
      expect((validExportRes.body as { count: number }).count).toBe(1);

      const validImportRes = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/artifacts/import-dir",
        token: "desktop",
        body: { sourceDir: validExportDir, threadId: "thread-reimport", workspace: dir },
      });
      expect(validImportRes.status).toBe(200);
      expect((validImportRes.body as { count: number }).count).toBe(1);

      const outsideDir = nodePath.join(dir, "route-outside");
      const escapeImportDir = nodePath.join(dir, "route-import-escape");
      const escapeEntry = nodePath.join(escapeImportDir, "bad-entry");
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.mkdirSync(nodePath.join(escapeEntry, "doc"), { recursive: true });
      fs.writeFileSync(nodePath.join(outsideDir, "secret.txt"), "secret");
      fs.writeFileSync(nodePath.join(escapeEntry, "doc", "doc.json"), "{}");
      fs.symlinkSync(
        nodePath.join(outsideDir, "secret.txt"),
        nodePath.join(escapeEntry, "doc", "escape.txt"),
      );

      const escapeImportRes = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/artifacts/import-dir",
        token: "desktop",
        body: { sourceDir: escapeImportDir },
      });
      expect(escapeImportRes.status).toBe(400);
      expect((escapeImportRes.body as { code?: string }).code).toBe("ARTIFACTS_SYMLINK_ESCAPE");

      const startValidRes = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/artifacts/start-session",
        token: "desktop",
        body: { artifactId: "art_list_docs", workspace: dir },
      });
      expect(startValidRes.status).toBe(200);
      const startValidBody = startValidRes.body as unknown as ArtifactStartSessionResponse;
      expect(startValidBody.started).toBe(true);
      expect(startValidBody.artifactId).toBe("art_list_docs");
      expect(startValidBody.artifactUrl).toBe("open-artifacts://artifact/art_list_docs");

      const startInvalidUrlRes = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/artifacts/start-session",
        token: "desktop",
        body: { artifactUrl: "https://evil.example/art" },
      });
      expect(startInvalidUrlRes.status).toBe(400);
      expect((startInvalidUrlRes.body as { code?: string }).code).toBe("ARTIFACTS_INVALID_URL");

      const startMissingRes = yield* invokeRoute(service, {
        method: "POST",
        path: "/api/xtwork/artifacts/start-session",
        token: "desktop",
        body: { artifactId: "art_does_not_exist" },
      });
      expect(startMissingRes.status).toBe(404);
      expect((startMissingRes.body as { code?: string }).code).toBe("ARTIFACTS_NOT_FOUND");

      const serviceWithCustomStart = {
        ...service,
        startSessionForArtifact: () =>
          Effect.fail(
            new ArtifactsServiceError({
              status: 404,
              message: "找不到指定的产物。",
              code: "ARTIFACTS_NOT_FOUND",
            }),
          ),
      };
      const customStartMissing = yield* invokeRoute(serviceWithCustomStart, {
        method: "POST",
        path: "/api/xtwork/artifacts/start-session",
        token: "desktop",
        body: { artifactId: "art_list_docs" },
      });
      expect(customStartMissing.status).toBe(404);
    }).pipe(Effect.scoped),
  );
});
