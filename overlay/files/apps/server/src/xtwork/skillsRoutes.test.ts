// @effect-diagnostics nodeBuiltinImport:off
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type LaunchEditorInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpRouter, HttpServerRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import type { ExternalLauncher } from "../process/externalLauncher.ts";
import {
  XtworkSkills,
  makeSkillsService,
  route as skillsRouteLayer,
  serveSkills,
  serveSkillsWithOptions,
  type SkillsService,
} from "./skillsRoutes.ts";

const makeFakeAuth = (subject: string, scopes: ReadonlyArray<string>) =>
  Layer.succeed(EnvironmentAuth, {
    authenticateHttpRequest: () =>
      Effect.succeed({
        sessionId: "sess-skills-1",
        subject,
        scopes,
        method: "bearer-session-token",
        role: "owner",
        client: {},
        expiresAt: "2026-12-31T23:59:59.000Z",
      }),
  } as unknown as Context.Service.Shape<typeof EnvironmentAuth>);

const invokeRoute = Effect.fnUntraced(function* (
  service: SkillsService,
  options: {
    readonly method: "GET" | "POST" | "PUT" | "DELETE";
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
  const res = yield* serveSkills(service).pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, serverReq),
    Effect.provide(authLayer),
  );
  const body =
    res.body._tag === "Uint8Array"
      ? (JSON.parse(new TextDecoder().decode(res.body.body)) as Record<string, unknown>)
      : {};
  return { status: res.status, headers: res.headers, body, rawResponse: res };
});

function writeSkill(dir: string, name: string, description: string, body = "# Steps\n\nRun.\n") {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}`,
    "utf8",
  );
}

it.layer(NodeServices.layer)("skillsRoutes", (it) => {
  it.effect("enforces Bearer 401, read scope 403, and desktop-bootstrap write 403 guards", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "xtwork-skills-auth-"));
      try {
        const service = yield* makeSkillsService({
          baseDir: join(root, "base"),
          homeDir: join(root, "home"),
        });

        const unauth = yield* invokeRoute(service, {
          method: "GET",
          path: "/api/xtwork/skills",
          cookie: "session=ignored",
        });
        expect(unauth.status).toBe(401);
        expect(unauth.headers["cache-control"]).toBe("no-store");

        const noReadScope = yield* invokeRoute(service, {
          method: "GET",
          path: "/api/xtwork/skills",
          token: "tok",
          scopes: [],
        });
        expect(noReadScope.status).toBe(403);

        const remoteReadOk = yield* invokeRoute(service, {
          method: "GET",
          path: "/api/xtwork/skills",
          token: "tok",
          subject: "remote-viewer",
          scopes: [AuthOrchestrationReadScope],
        });
        expect(remoteReadOk.status).toBe(200);
        expect(remoteReadOk.headers["cache-control"]).toBe("no-store");

        const remotePutConfig = yield* invokeRoute(service, {
          method: "PUT",
          path: "/api/xtwork/skills/config",
          token: "tok",
          subject: "remote-viewer",
          scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
          body: { folders: { codex: false } },
        });
        expect(remotePutConfig.status).toBe(403);

        const remotePost = yield* invokeRoute(service, {
          method: "POST",
          path: "/api/xtwork/skills",
          token: "tok",
          subject: "remote-viewer",
          body: { name: "x", content: "---\nname: x\ndescription: x\n---\n" },
        });
        expect(remotePost.status).toBe(403);

        const remoteDelete = yield* invokeRoute(service, {
          method: "DELETE",
          path: "/api/xtwork/skills/personal:x",
          token: "tok",
          subject: "remote-viewer",
        });
        expect(remoteDelete.status).toBe(403);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }),
  );

  it.effect("serves full CRUD, config update, toggle, refresh, open-folder, suggestion lifecycle, and SSE events", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "xtwork-skills-routes-"));
      try {
        const baseDir = join(root, "base");
        const homeDir = join(root, "home");
        const bundledDir = join(root, "bundled", "skills");
        writeSkill(join(bundledDir, "pdf"), "pdf", "PDF helper");

        const openedPaths: LaunchEditorInput[] = [];
        const fakeLauncher = {
          launchEditor: (input: LaunchEditorInput) =>
            Effect.sync(() => {
              openedPaths.push(input);
            }),
        } as unknown as ExternalLauncher["Service"];

        const service = yield* makeSkillsService({
          baseDir,
          bundledSkillsDir: bundledDir,
          homeDir,
          externalLauncher: fakeLauncher,
        });

        const catalog = yield* invokeRoute(service, {
          method: "GET",
          path: "/api/xtwork/skills",
          token: "desktop",
        });
        expect(catalog.status).toBe(200);
        expect(catalog.body.totalCount).toBe(1);

        const detail = yield* invokeRoute(service, {
          method: "GET",
          path: "/api/xtwork/skills/bundled%3Apdf",
          token: "desktop",
        });
        expect(detail.status).toBe(200);
        expect((detail.body.skill as { content: string }).content).toBe("# Steps\n\nRun.");

        const missingDetail = yield* invokeRoute(service, {
          method: "GET",
          path: "/api/xtwork/skills/personal%3Adoes-not-exist",
          token: "desktop",
        });
        expect(missingDetail.status).toBe(404);

        const toggleOff = yield* invokeRoute(service, {
          method: "PUT",
          path: "/api/xtwork/skills/bundled%3Apdf",
          token: "desktop",
          body: { enabled: false },
        });
        expect(toggleOff.status).toBe(200);
        expect(toggleOff.body.enabledCount).toBe(0);

        const updateCfg = yield* invokeRoute(service, {
          method: "PUT",
          path: "/api/xtwork/skills/config",
          token: "desktop",
          body: { folders: { codex: false }, extraction: { minToolCalls: 8, autoSave: true } },
        });
        expect(updateCfg.status).toBe(200);
        expect(
          (updateCfg.body.config as { extraction: { minToolCalls: number; autoSave: boolean } })
            .extraction,
        ).toEqual({
          enabled: false,
          minToolCalls: 8,
          autoSave: true,
        });

        const created = yield* invokeRoute(service, {
          method: "POST",
          path: "/api/xtwork/skills",
          token: "desktop",
          body: {
            name: "deploy-flow",
            content: "---\nname: deploy-flow\ndescription: Deploy workflow\n---\n\nRun deploy.\n",
          },
        });
        expect(created.status).toBe(200);
        expect((created.body.skill as { id: string }).id).toBe("personal:deploy-flow");

        const deleteBundled = yield* invokeRoute(service, {
          method: "DELETE",
          path: "/api/xtwork/skills/bundled%3Apdf",
          token: "desktop",
        });
        expect(deleteBundled.status).toBe(403);

        const deletePersonal = yield* invokeRoute(service, {
          method: "DELETE",
          path: "/api/xtwork/skills/personal%3Adeploy-flow",
          token: "desktop",
        });
        expect(deletePersonal.status).toBe(200);
        expect(deletePersonal.body.deletedId).toBe("personal:deploy-flow");

        const refreshRes = yield* invokeRoute(service, {
          method: "POST",
          path: "/api/xtwork/skills/refresh",
          token: "desktop",
        });
        expect(refreshRes.status).toBe(200);
        expect((refreshRes.body.snapshot as { totalCount: number }).totalCount).toBe(1);

        const openFolderRes = yield* invokeRoute(service, {
          method: "POST",
          path: "/api/xtwork/skills/open-folder",
          token: "desktop",
        });
        expect(openFolderRes.status).toBe(200);
        expect(openFolderRes.body).toEqual({ opened: true, path: service.personalDir });
        expect(openedPaths.length).toBe(1);

        yield* service.upsertSuggestion({
          id: "sug-route-1",
          threadId: "thread-r1",
          runId: "run-r1",
          status: "pending",
          action: "create",
          skillName: "triage-bug",
          skillDescription: "Bug triage flow",
          reasoning: "Repeatable",
          content: "---\nname: triage-bug\ndescription: Bug triage flow\n---\n\nInspect logs.\n",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        });

        const listed = yield* invokeRoute(service, {
          method: "GET",
          path: "/api/xtwork/skills/suggestions?threadId=thread-r1",
          token: "desktop",
        });
        expect(listed.status).toBe(200);
        expect((listed.body.suggestion as { id: string }).id).toBe("sug-route-1");

        const accepted = yield* invokeRoute(service, {
          method: "POST",
          path: "/api/xtwork/skills/suggestions/sug-route-1/accept",
          token: "desktop",
          body: {
            content:
              "---\nname: triage-bug\ndescription: Edited bug triage flow\n---\n\nEdited steps.\n",
          },
        });
        expect(accepted.status).toBe(200);
        expect((accepted.body.suggestion as { status: string }).status).toBe("created");

        yield* service.upsertSuggestion({
          id: "sug-route-2",
          threadId: "thread-r1",
          runId: "run-r2",
          status: "pending",
          action: "create",
          skillName: "skip-me",
          skillDescription: "Skip",
          reasoning: "Test dismiss",
          content: "---\nname: skip-me\ndescription: Skip\n---\n",
          createdAt: "2026-01-01T00:02:00.000Z",
          updatedAt: "2026-01-01T00:02:00.000Z",
        });
        const dismissed = yield* invokeRoute(service, {
          method: "POST",
          path: "/api/xtwork/skills/suggestions/sug-route-2/dismiss",
          token: "desktop",
        });
        expect(dismissed.status).toBe(200);
        expect((dismissed.body.suggestion as { status: string }).status).toBe("dismissed");

        const sseRes = yield* invokeRoute(service, {
          method: "GET",
          path: "/api/xtwork/skills/events",
          token: "desktop",
        });
        expect(sseRes.status).toBe(200);
        expect(sseRes.headers["content-type"]).toContain("text/event-stream");
        expect(sseRes.headers["cache-control"]).toBe("no-store, no-transform");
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
          yield* service.refresh("sse-check");
          const chunks = [...(yield* Fiber.join(chunksFiber))];
          expect(chunks[0]).toBe(": connected\n\n");
          expect(chunks[1]).toContain("event: skills_changed");
          expect(chunks[1]).toContain('"reason":"sse-check"');
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }).pipe(Effect.scoped),
  );

  it.effect("returns 409 on duplicate skill creation and 403 when DELETE targets a symlink inside an ancestor symlink", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "xtwork-skills-routes-sec-"));
      try {
        const baseDir = join(root, "base");
        const homeDir = join(root, "home");
        const personalDir = join(baseDir, "skills");
        const externalGroup = join(root, "external-group");
        const externalSkill = join(root, "external-skill");
        mkdirSync(personalDir, { recursive: true });
        mkdirSync(externalGroup, { recursive: true });
        writeSkill(externalSkill, "alias-skill", "External alias skill");

        const linkType = process.platform === "win32" ? "junction" : "dir";
        symlinkSync(externalSkill, join(externalGroup, "alias-skill"), linkType);
        symlinkSync(externalGroup, join(personalDir, "group"), linkType);

        const service = yield* makeSkillsService({ baseDir, homeDir });

        const firstCreate = yield* invokeRoute(service, {
          method: "POST",
          path: "/api/xtwork/skills",
          token: "desktop",
          body: {
            name: "unique-flow",
            content: "---\nname: unique-flow\ndescription: First version\n---\n\nV1.\n",
          },
        });
        expect(firstCreate.status).toBe(200);

        const secondCreate = yield* invokeRoute(service, {
          method: "POST",
          path: "/api/xtwork/skills",
          token: "desktop",
          body: {
            name: "unique-flow",
            content: "---\nname: unique-flow\ndescription: Overwrite attempt\n---\n\nV2.\n",
          },
        });
        expect(secondCreate.status).toBe(409);
        expect(secondCreate.body.code).toBe("SKILL_ALREADY_EXISTS");

        const deleteAncestorEscape = yield* invokeRoute(service, {
          method: "DELETE",
          path: "/api/xtwork/skills/personal%3Agroup%2Falias-skill",
          token: "desktop",
        });
        expect(deleteAncestorEscape.status).toBe(403);
        expect(lstatSync(join(externalGroup, "alias-skill")).isSymbolicLink()).toBe(true);
        expect(existsSync(join(externalSkill, "SKILL.md"))).toBe(true);

        yield* service.upsertSuggestion({
          id: "sug-route-missing-target",
          threadId: "thread-missing",
          runId: "run-1",
          status: "pending",
          action: "update",
          skillName: "vanished-ext",
          skillDescription: "Vanished external skill",
          reasoning: "Test 409 on missing target dir",
          content: "---\nname: vanished-ext\ndescription: Vanished\n---\n\nSteps.\n",
          targetSkillId: "agents:deadbeef12345678",
          targetSkillPath: join(root, "does-not-exist-ext"),
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        });
        const missingTargetAccept = yield* invokeRoute(service, {
          method: "POST",
          path: "/api/xtwork/skills/suggestions/sug-route-missing-target/accept",
          token: "desktop",
          body: {},
        });
        expect(missingTargetAccept.status).toBe(409);
        expect(missingTargetAccept.body.code).toBe("TARGET_SKILL_UNAVAILABLE");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }),
  );

  it.effect("mounts HttpRouter wildcard routes without duplicate declarations and serves base and subpaths", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "xtwork-skills-router-mount-"));
      try {
        const baseDir = join(root, "data");
        const homeDir = join(root, "home");
        mkdirSync(baseDir, { recursive: true });
        mkdirSync(homeDir, { recursive: true });
        const service = yield* makeSkillsService({ baseDir, homeDir }).pipe(
          Effect.provide(NodeServices.layer),
        );
        const mounted = Layer.mergeAll(
          skillsRouteLayer.pipe(Layer.provide(Layer.succeed(XtworkSkills, service))),
          makeFakeAuth("desktop-bootstrap", [
            AuthOrchestrationReadScope,
            AuthOrchestrationOperateScope,
          ]),
        );
        const { handler, dispose } = HttpRouter.toWebHandler(mounted);
        try {
          const listRes = yield* Effect.promise(() =>
            handler(
              new Request("http://127.0.0.1/api/xtwork/skills", {
                method: "GET",
                headers: { authorization: "Bearer desktop" },
              }),
            ),
          );
          expect(listRes.status).toBe(200);

          const createRes = yield* Effect.promise(() =>
            handler(
              new Request("http://127.0.0.1/api/xtwork/skills", {
                method: "POST",
                headers: {
                  authorization: "Bearer desktop",
                  "content-type": "application/json",
                },
                body: JSON.stringify({
                  name: "router-mounted-skill",
                  content: "---\nname: router-mounted-skill\ndescription: Router mount test\n---\n\nSteps.\n",
                }),
              }),
            ),
          );
          expect(createRes.status).toBe(200);
          const created = yield* Effect.promise(
            () => createRes.json() as Promise<{ skill?: { name?: string } }>,
          );
          expect(created.skill?.name).toBe("router-mounted-skill");

          const refreshRes = yield* Effect.promise(() =>
            handler(
              new Request("http://127.0.0.1/api/xtwork/skills/refresh", {
                method: "POST",
                headers: {
                  authorization: "Bearer desktop",
                  "content-type": "application/json",
                },
                body: JSON.stringify({}),
              }),
            ),
          );
          expect(refreshRes.status).toBe(200);

          yield* service.upsertSuggestion({
            id: "sug-http-pending-a",
            threadId: "thread-http-order",
            runId: "run-1",
            status: "pending",
            action: "create",
            skillName: "pending-a",
            skillDescription: "Older pending A",
            reasoning: "Pending A",
            content: "---\nname: pending-a\ndescription: Older pending A\n---\n\nSteps.\n",
            createdAt: "2026-12-10T10:00:00.000Z",
            updatedAt: "2026-12-10T10:00:00.000Z",
          });
          yield* service.upsertSuggestion({
            id: "sug-http-newer-b",
            threadId: "thread-http-order",
            runId: "run-2",
            status: "pending",
            action: "create",
            skillName: "newer-b",
            skillDescription: "Newer B",
            reasoning: "Newer B",
            content: "---\nname: newer-b\ndescription: Newer B\n---\n\nSteps.\n",
            createdAt: "2026-12-10T10:05:00.000Z",
            updatedAt: "2026-12-10T10:05:00.000Z",
          });
          yield* service.dismissSuggestion("sug-http-newer-b");

          const suggestionsRes = yield* Effect.promise(() =>
            handler(
              new Request("http://127.0.0.1/api/xtwork/skills/suggestions?threadId=thread-http-order", {
                method: "GET",
                headers: { authorization: "Bearer desktop" },
              }),
            ),
          );
          expect(suggestionsRes.status).toBe(200);
          const suggestionsBody = yield* Effect.promise(
            () => suggestionsRes.json() as Promise<{ suggestion: { id: string; status: string } | null }>,
          );
          expect(suggestionsBody.suggestion?.id).toBe("sug-http-pending-a");
          expect(suggestionsBody.suggestion?.status).toBe("pending");
        } finally {
          yield* Effect.promise(() => dispose());
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }),
  );

  it.effect("serves diagnostics and import preview/execute with 401/403/413/409 guards, disabled inheritance, and skills_changed SSE", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "xtwork-skills-import-routes-"));
      try {
        const baseDir = join(root, "base");
        const homeDir = join(root, "home");
        const bundledDir = join(root, "bundled");
        const legacyDir = join(root, "legacy");
        writeSkill(join(bundledDir, "dup"), "dup-skill", "Bundled dup");
        writeSkill(join(baseDir, "skills", "dup"), "dup-skill", "Personal dup");
        mkdirSync(join(baseDir, "skills", "invalid-one"), { recursive: true });
        writeFileSync(join(baseDir, "skills", "invalid-one", "SKILL.md"), "missing frontmatter");

        mkdirSync(join(legacyDir, "agent-workspaces", "ws-a", "skills", "imported-a"), {
          recursive: true,
        });
        writeFileSync(
          join(legacyDir, "agent-workspaces", "ws-a", "skills", "imported-a", "SKILL.md"),
          "# 导入技能A\n\n自动补全描述正文。\n",
        );
        mkdirSync(join(legacyDir, "agent-workspaces", "ws-a", "skills-inactive", "paused-b"), {
          recursive: true,
        });
        writeFileSync(
          join(legacyDir, "agent-workspaces", "ws-a", "skills-inactive", "paused-b", "SKILL.md"),
          "---\nname: paused-b\ndescription: Paused in v1\n---\n\nBody.\n",
        );

        const service = yield* makeSkillsService({
          baseDir,
          bundledSkillsDir: bundledDir,
          homeDir,
        });

        const diagUnauth = yield* invokeRoute(service, {
          method: "GET",
          path: "/api/xtwork/skills/diagnostics",
        });
        expect(diagUnauth.status).toBe(401);

        const diagRemoteViewer = yield* invokeRoute(service, {
          method: "GET",
          path: "/api/xtwork/skills/diagnostics",
          token: "remote",
          subject: "remote-viewer",
          scopes: [AuthOrchestrationReadScope],
        });
        expect(diagRemoteViewer.status).toBe(403);

        const diagDesktopReadOnly = yield* invokeRoute(service, {
          method: "GET",
          path: "/api/xtwork/skills/diagnostics",
          token: "desktop-ro",
          subject: "desktop-bootstrap",
          scopes: [AuthOrchestrationReadScope],
        });
        expect(diagDesktopReadOnly.status).toBe(403);

        const listRemoteViewer = yield* invokeRoute(service, {
          method: "GET",
          path: "/api/xtwork/skills",
          token: "remote",
          subject: "remote-viewer",
          scopes: [AuthOrchestrationReadScope],
        });
        expect(listRemoteViewer.status).toBe(200);
        expect(listRemoteViewer.body.diagnostics).toBeUndefined();
        expect(JSON.stringify(listRemoteViewer.body)).not.toContain("invalid-one");

        const listDesktopReadOnly = yield* invokeRoute(service, {
          method: "GET",
          path: "/api/xtwork/skills",
          token: "desktop-ro",
          subject: "desktop-bootstrap",
          scopes: [AuthOrchestrationReadScope],
        });
        expect(listDesktopReadOnly.status).toBe(200);
        expect(listDesktopReadOnly.body.diagnostics).toBeUndefined();
        expect(JSON.stringify(listDesktopReadOnly.body)).not.toContain("invalid-one");

        const listDesktopOperator = yield* invokeRoute(service, {
          method: "GET",
          path: "/api/xtwork/skills",
          token: "desktop",
        });
        expect(listDesktopOperator.status).toBe(200);
        expect(listDesktopOperator.body.diagnostics).toBeDefined();

        const diagOk = yield* invokeRoute(service, {
          method: "GET",
          path: "/api/xtwork/skills/diagnostics",
          token: "desktop",
        });
        expect(diagOk.status).toBe(200);
        const diagPayload = diagOk.body.diagnostics as {
          readonly skipped: ReadonlyArray<unknown>;
          readonly shadowed: ReadonlyArray<unknown>;
        };
        expect(diagPayload.skipped.length).toBeGreaterThanOrEqual(1);
        expect(diagPayload.shadowed.length).toBe(1);

        const remotePreview = yield* invokeRoute(service, {
          method: "POST",
          path: "/api/xtwork/skills/import/preview",
          token: "tok",
          subject: "remote-client",
          body: { sourceKind: "legacy", legacySourceDir: legacyDir },
        });
        expect(remotePreview.status).toBe(403);

        const oversizedReq = HttpServerRequest.fromWeb(
          new Request("http://127.0.0.1:3773/api/xtwork/skills/import/preview", {
            method: "POST",
            headers: {
              authorization: "Bearer desktop",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              sourceKind: "legacy",
              legacySourceDir: legacyDir,
              padding: "x".repeat(400),
            }),
          }),
        );
        const oversizedRes = yield* serveSkillsWithOptions(service, { maxImportBodyBytes: 128 }).pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, oversizedReq),
          Effect.provide(
            makeFakeAuth("desktop-bootstrap", [
              AuthOrchestrationReadScope,
              AuthOrchestrationOperateScope,
            ]),
          ),
        );
        expect(oversizedRes.status).toBe(413);

        const previewRes = yield* invokeRoute(service, {
          method: "POST",
          path: "/api/xtwork/skills/import/preview",
          token: "desktop",
          body: {
            sourceKind: "legacy",
            legacySourceDir: legacyDir,
            conflictPolicy: "skip",
            preserveLegacyDisabledState: true,
          },
        });
        expect(previewRes.status).toBe(200);
        const previewFingerprint = previewRes.body.previewFingerprint as string;
        expect(typeof previewFingerprint).toBe("string");

        const driftRes = yield* invokeRoute(service, {
          method: "POST",
          path: "/api/xtwork/skills/import/execute",
          token: "desktop",
          body: {
            sourceKind: "legacy",
            legacySourceDir: legacyDir,
            conflictPolicy: "skip",
            preserveLegacyDisabledState: true,
            expectedPreviewFingerprint: "stale-fingerprint",
          },
        });
        expect(driftRes.status).toBe(409);

        const eventFiber = yield* service
          .subscribeEvents()
          .pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped);
        yield* Effect.yieldNow;

        const execRes = yield* invokeRoute(service, {
          method: "POST",
          path: "/api/xtwork/skills/import/execute",
          token: "desktop",
          body: {
            sourceKind: "legacy",
            legacySourceDir: legacyDir,
            conflictPolicy: "skip",
            preserveLegacyDisabledState: true,
            expectedPreviewFingerprint: previewFingerprint,
          },
        });
        expect(execRes.status).toBe(200);
        const summary = execRes.body.summary as { readonly imported: number; readonly failed: number };
        expect(summary.imported).toBe(2);
        expect(summary.failed).toBe(0);

        const events = yield* Fiber.join(eventFiber);
        expect(events[0]?.type).toBe("skills_changed");

        const afterSnapshot = yield* service.getSnapshot();
        const pausedSkill = afterSnapshot.skills.find((s) => s.id === "personal:paused-b");
        expect(pausedSkill?.enabled).toBe(false);

        const demoDir = join(root, "demo");
        writeSkill(demoDir, "demo-skill", "Demo");
        const trailingSpaceRes = yield* invokeRoute(service, {
          method: "POST",
          path: "/api/xtwork/skills/import/preview",
          token: "desktop",
          body: {
            sourceKind: "directory",
            directoryPath: `${demoDir} `,
          },
        });
        expect(trailingSpaceRes.status).toBe(400);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }),
  );
});
