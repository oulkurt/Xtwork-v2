import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as LegacyImportRoutes from "./legacyImportRoutes.ts";

const layerRealGit = GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer));

const layerGitWorkflow = GitWorkflow.layer.pipe(
  Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
  Layer.provide(Layer.mock(GitManager.GitManager)({})),
);

const layerEnrichment = ProjectEnrichmentService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: () => Effect.succeed(null),
      }),
      Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
        invalidate: () => Effect.void,
        resolvePath: () => Effect.succeed(null),
      }),
    ),
  ),
);

function makeAuthLayer(options: {
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly subject?: string;
  readonly reject?: boolean;
}) {
  return Layer.mock(EnvironmentAuth.EnvironmentAuth, {
    authenticateHttpRequest: () =>
      options.reject
        ? Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError({}))
        : Effect.succeed({
            sessionId: AuthSessionId.make("legacy-route-test"),
            subject: options.subject ?? "desktop-bootstrap",
            method: "bearer-access-token" as const,
            scopes: options.scopes,
          }),
  });
}

function makeWebHandler(
  baseDir: string,
  auth: {
    readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
    readonly subject?: string;
    readonly reject?: boolean;
  },
) {
  const infraLayer = Layer.mergeAll(
    RuntimeLayer.layerEventSink,
    ProjectionStore.layer,
    RuntimeLayer.layerProjectService,
    ManagedProjectFolders.layer.pipe(Layer.provide(RuntimeLayer.layerProjectService)),
  );
  const fullLayer = LegacyImportRoutes.route.pipe(
    Layer.provide(LegacyImportRoutes.layer),
    Layer.provideMerge(makeAuthLayer(auth)),
    Layer.provide(infraLayer),
    Layer.provide(layerEnrichment),
    Layer.provide(WorkspacePaths.layer),
    Layer.provide(layerGitWorkflow),
    Layer.provide(layerRealGit),
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(ServerConfig.layerTest(baseDir, baseDir)),
    Layer.provide(NodeHttpPlatform.layer),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return HttpRouter.toWebHandler(fullLayer, { disableLogger: true });
}

describe("legacy import HTTP routes security and validation", () => {
  it("enforces local desktop authentication on all three routes, rejects missing fingerprint / empty retrySessionKeys / preview drift, and succeeds on confirmed preview", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-routes-"));
    const baseDir = join(tempRoot, "state");
    const sourceDir = join(tempRoot, "legacy-backup");
    mkdirSync(baseDir, { recursive: true });
    mkdirSync(join(sourceDir, "conversations"), { recursive: true });
    writeFileSync(
      join(sourceDir, "conversations.json"),
      JSON.stringify({
        version: 1,
        conversations: [{ id: "c1", title: "测试会话", createdAt: 1700003000000 }],
      }),
    );
    writeFileSync(
      join(sourceDir, "conversations", "c1.jsonl"),
      `${JSON.stringify({ id: "m1", role: "user", content: "SENSITIVE_BODY_NEVER_LEAK", createdAt: 1700003001000 })}\n`,
    );

    const pairedHandler = makeWebHandler(baseDir, {
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      subject: "paired-remote-device",
    });
    const readOnlyDesktopHandler = makeWebHandler(baseDir, {
      scopes: [AuthOrchestrationReadScope],
      subject: "desktop-bootstrap",
    });
    const fullDesktopHandler = makeWebHandler(baseDir, {
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      subject: "desktop-bootstrap",
    });

    try {
      const post = (
        target: ReturnType<typeof makeWebHandler>,
        path: string,
        body: unknown,
        headers: Record<string, string>,
      ) =>
        target.handler(
          new Request(`http://127.0.0.1${path}`, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
          }),
        );

      const unauth = await post(
        fullDesktopHandler,
        "/api/xtwork/legacy-import/sources",
        { includeDefaultPaths: false, customDir: sourceDir },
        { "content-type": "application/json", cookie: "session=fake" },
      );
      assert.equal(unauth.status, 401);

      for (const path of [
        "/api/xtwork/legacy-import/sources",
        "/api/xtwork/legacy-import/preview",
        "/api/xtwork/legacy-import/execute",
      ]) {
        const res = await post(
          pairedHandler,
          path,
          {
            sourceDir,
            customDir: sourceDir,
            includeDefaultPaths: false,
            expectedPreviewFingerprint: "abc",
          },
          {
            authorization: "Bearer paired-token",
            "content-type": "application/json",
          },
        );
        assert.equal(res.status, 403);
      }

      const readOnlyExec = await post(
        readOnlyDesktopHandler,
        "/api/xtwork/legacy-import/execute",
        { sourceDir, expectedPreviewFingerprint: "abc" },
        {
          authorization: "Bearer desktop-token",
          "content-type": "application/json",
        },
      );
      assert.equal(readOnlyExec.status, 403);

      const desktopHeaders = {
        authorization: "Bearer desktop-token",
        "content-type": "application/json",
      };

      const sourcesRes = await post(
        fullDesktopHandler,
        "/api/xtwork/legacy-import/sources",
        { includeDefaultPaths: false, customDir: sourceDir },
        desktopHeaders,
      );
      assert.equal(sourcesRes.status, 200);
      const sourcesJson = (await sourcesRes.json()) as {
        readonly sources: ReadonlyArray<{ readonly chatConversationCount: number }>;
      };
      assert.equal(sourcesJson.sources.length, 1);
      assert.equal(sourcesJson.sources[0]!.chatConversationCount, 1);

      const previewRes = await post(
        fullDesktopHandler,
        "/api/xtwork/legacy-import/preview",
        { sourceDir },
        desktopHeaders,
      );
      assert.equal(previewRes.status, 200);
      const previewJson = (await previewRes.json()) as { readonly previewFingerprint: string };
      assert.isTrue(previewJson.previewFingerprint.length > 0);

      const noFpExec = await post(
        fullDesktopHandler,
        "/api/xtwork/legacy-import/execute",
        { sourceDir },
        desktopHeaders,
      );
      assert.equal(noFpExec.status, 400);

      const emptyRetryExec = await post(
        fullDesktopHandler,
        "/api/xtwork/legacy-import/execute",
        {
          sourceDir,
          expectedPreviewFingerprint: previewJson.previewFingerprint,
          retrySessionKeys: [],
        },
        desktopHeaders,
      );
      assert.equal(emptyRetryExec.status, 400);

      writeFileSync(
        join(sourceDir, "conversations", "c1.jsonl"),
        `${JSON.stringify({ id: "m1", role: "user", content: "SENSITIVE_BODY_CHANGED", createdAt: 1700003001000 })}\n`,
      );
      const driftedExec = await post(
        fullDesktopHandler,
        "/api/xtwork/legacy-import/execute",
        {
          sourceDir,
          expectedPreviewFingerprint: previewJson.previewFingerprint,
        },
        desktopHeaders,
      );
      assert.equal(driftedExec.status, 409);
      const driftedText = await driftedExec.text();
      assert.include(driftedText, "preview_drifted");
      assert.notInclude(driftedText, "SENSITIVE_BODY");

      const refreshedPreview = (await (
        await post(
          fullDesktopHandler,
          "/api/xtwork/legacy-import/preview",
          { sourceDir },
          desktopHeaders,
        )
      ).json()) as { readonly previewFingerprint: string };

      const okExec = await post(
        fullDesktopHandler,
        "/api/xtwork/legacy-import/execute",
        {
          sourceDir,
          expectedPreviewFingerprint: refreshedPreview.previewFingerprint,
        },
        desktopHeaders,
      );
      assert.equal(okExec.status, 200);
      const okJson = (await okExec.json()) as { readonly summary: { readonly imported: number } };
      assert.equal(okJson.summary.imported, 1);
    } finally {
      await Promise.all([
        pairedHandler.dispose(),
        readOnlyDesktopHandler.dispose(),
        fullDesktopHandler.dispose(),
      ]);
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("skips planning.db and vault inspection when includeCalendarAndVault is false while keeping plugin full detection intact", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-sources-scope-"));
    const baseDir = join(tempRoot, "state");
    const backupWithBoth = join(tempRoot, "backup-both");
    const backupCalendarOnly = join(tempRoot, "backup-calendar-only");
    const vaultRoot = join(tempRoot, "obsidian-vault");
    mkdirSync(baseDir, { recursive: true });
    mkdirSync(join(backupWithBoth, "conversations"), { recursive: true });
    mkdirSync(backupCalendarOnly, { recursive: true });
    mkdirSync(vaultRoot, { recursive: true });

    const createClosedWalPlanningDb = (dir: string) => {
      const dbPath = join(dir, "planning.db");
      const db = new DatabaseSync(dbPath);
      try {
        db.exec("PRAGMA journal_mode = WAL;");
        db.exec("CREATE TABLE calendar_events (id TEXT PRIMARY KEY, title TEXT);");
        db.exec("INSERT INTO calendar_events (id, title) VALUES ('e1', '周会');");
      } finally {
        db.close();
      }
      assert.isFalse(existsSync(`${dbPath}-shm`));
      assert.isFalse(existsSync(`${dbPath}-wal`));
      return dbPath;
    };

    const bothDbPath = createClosedWalPlanningDb(backupWithBoth);
    const calOnlyDbPath = createClosedWalPlanningDb(backupCalendarOnly);
    writeFileSync(
      join(backupWithBoth, "vault.json"),
      JSON.stringify({ rootPath: vaultRoot, displayName: "工作笔记" }),
    );
    writeFileSync(
      join(backupCalendarOnly, "vault.json"),
      JSON.stringify({ rootPath: vaultRoot, displayName: "工作笔记" }),
    );
    writeFileSync(
      join(backupWithBoth, "conversations.json"),
      JSON.stringify({
        version: 1,
        conversations: [{ id: "c1", title: "测试对话", createdAt: 1700003000000 }],
      }),
    );
    writeFileSync(
      join(backupWithBoth, "conversations", "c1.jsonl"),
      `${JSON.stringify({ id: "m1", role: "user", content: "你好", createdAt: 1700003001000 })}\n`,
    );

    const handler = makeWebHandler(baseDir, {
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      subject: "desktop-bootstrap",
    });

    try {
      const postSources = (body: unknown) =>
        handler.handler(
          new Request("http://127.0.0.1/api/xtwork/legacy-import/sources", {
            method: "POST",
            headers: {
              authorization: "Bearer desktop-token",
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
          }),
        );

      const chatOnlyRes = await postSources({
        includeDefaultPaths: false,
        customDir: backupWithBoth,
        includeCalendarAndVault: false,
      });
      assert.equal(chatOnlyRes.status, 200);
      const chatOnlyJson = (await chatOnlyRes.json()) as {
        readonly sources: ReadonlyArray<{
          readonly hasConversations: boolean;
          readonly chatConversationCount: number;
          readonly planningDbPath?: string;
          readonly calendarEventCount: number;
          readonly vaultRootPath?: string;
        }>;
      };
      assert.equal(chatOnlyJson.sources.length, 1);
      assert.isTrue(chatOnlyJson.sources[0]!.hasConversations);
      assert.equal(chatOnlyJson.sources[0]!.chatConversationCount, 1);
      assert.isUndefined(chatOnlyJson.sources[0]!.planningDbPath);
      assert.equal(chatOnlyJson.sources[0]!.calendarEventCount, 0);
      assert.isUndefined(chatOnlyJson.sources[0]!.vaultRootPath);
      assert.isFalse(existsSync(`${bothDbPath}-shm`));
      assert.isFalse(existsSync(`${bothDbPath}-wal`));

      const calOnlySkippedRes = await postSources({
        includeDefaultPaths: false,
        customDir: backupCalendarOnly,
        includeCalendarAndVault: false,
      });
      assert.equal(calOnlySkippedRes.status, 200);
      const calOnlySkippedJson = (await calOnlySkippedRes.json()) as {
        readonly sources: ReadonlyArray<unknown>;
      };
      assert.equal(calOnlySkippedJson.sources.length, 0);
      assert.isFalse(existsSync(`${calOnlyDbPath}-shm`));
      assert.isFalse(existsSync(`${calOnlyDbPath}-wal`));

      const pluginFullRes = await postSources({
        includeDefaultPaths: false,
        customDir: backupCalendarOnly,
        includeCalendarAndVault: true,
      });
      assert.equal(pluginFullRes.status, 200);
      const pluginFullJson = (await pluginFullRes.json()) as {
        readonly sources: ReadonlyArray<{
          readonly planningDbPath?: string;
          readonly calendarEventCount: number;
          readonly vaultRootPath?: string;
        }>;
      };
      assert.equal(pluginFullJson.sources.length, 1);
      assert.isDefined(pluginFullJson.sources[0]!.planningDbPath);
      assert.equal(pluginFullJson.sources[0]!.calendarEventCount, 1);
      assert.equal(pluginFullJson.sources[0]!.vaultRootPath, realpathSync(vaultRoot));
      assert.isFalse(existsSync(`${calOnlyDbPath}-shm`));
      assert.isFalse(existsSync(`${calOnlyDbPath}-wal`));
    } finally {
      await handler.dispose();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("enforces desktop auth on thread-policy and returns real full, partial, and unavailable legacy scopes", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-policy-route-"));
    const baseDir = join(tempRoot, "state");
    const sourceDir = join(tempRoot, "legacy-backup");
    mkdirSync(baseDir, { recursive: true });
    mkdirSync(join(sourceDir, "conversations"), { recursive: true });
    writeFileSync(
      join(sourceDir, "conversations.json"),
      JSON.stringify({
        version: 1,
        conversations: [
          { id: "c-full", title: "完整旧对话", createdAt: 1700004000000 },
          { id: "c-split", title: "含分隔线旧对话", createdAt: 1700004100000, contextDividers: ["m-old"] },
        ],
      }),
    );
    writeFileSync(
      join(sourceDir, "conversations", "c-full.jsonl"),
      `${JSON.stringify({ id: "mf1", role: "user", content: "你好", createdAt: 1700004001000 })}\n`,
    );
    writeFileSync(
      join(sourceDir, "conversations", "c-split.jsonl"),
      [
        JSON.stringify({ id: "m-old", role: "user", content: "更早的旧内容", createdAt: 1700004101000 }),
        JSON.stringify({ id: "m-new", role: "user", content: "分隔线后内容", createdAt: 1700004102000 }),
      ].join("\n") + "\n",
    );

    const pairedHandler = makeWebHandler(baseDir, {
      scopes: [AuthOrchestrationReadScope],
      subject: "paired-remote-device",
    });
    const fullDesktopHandler = makeWebHandler(baseDir, {
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      subject: "desktop-bootstrap",
    });

    try {
      const desktopHeaders = {
        authorization: "Bearer desktop-token",
        "content-type": "application/json",
      };

      const pairedRes = await pairedHandler.handler(
        new Request("http://127.0.0.1/api/xtwork/legacy-import/thread-policy", {
          method: "POST",
          headers: desktopHeaders,
          body: JSON.stringify({ threadId: "legacy-chat-unknown" }),
        }),
      );
      assert.equal(pairedRes.status, 403);

      const previewRes = await fullDesktopHandler.handler(
        new Request("http://127.0.0.1/api/xtwork/legacy-import/preview", {
          method: "POST",
          headers: desktopHeaders,
          body: JSON.stringify({ sourceDir }),
        }),
      );
      assert.equal(previewRes.status, 200);
      const preview = (await previewRes.json()) as { readonly previewFingerprint: string };

      const execRes = await fullDesktopHandler.handler(
        new Request("http://127.0.0.1/api/xtwork/legacy-import/execute", {
          method: "POST",
          headers: desktopHeaders,
          body: JSON.stringify({
            sourceDir,
            expectedPreviewFingerprint: preview.previewFingerprint,
          }),
        }),
      );
      assert.equal(execRes.status, 200);
      const execJson = (await execRes.json()) as {
        readonly items: ReadonlyArray<{ readonly title: string; readonly threadId?: string }>;
      };
      const fullThreadId = execJson.items.find((s) => s.title === "完整旧对话")?.threadId;
      const splitThreadId = execJson.items.find((s) => s.title === "含分隔线旧对话")?.threadId;
      assert.isDefined(fullThreadId);
      assert.isDefined(splitThreadId);

      const queryPolicy = async (threadId: string) => {
        const res = await fullDesktopHandler.handler(
          new Request("http://127.0.0.1/api/xtwork/legacy-import/thread-policy", {
            method: "POST",
            headers: desktopHeaders,
            body: JSON.stringify({ threadId }),
          }),
        );
        assert.equal(res.status, 200);
        return (await res.json()) as {
          readonly threadId: string;
          readonly isLegacyThread: boolean;
          readonly scope: string;
        };
      };

      const normalPolicy = await queryPolicy("thr-normal-1");
      assert.deepEqual(normalPolicy, {
        threadId: "thr-normal-1",
        isLegacyThread: false,
        scope: "full",
      });

      const fullPolicy = await queryPolicy(fullThreadId!);
      assert.deepEqual(fullPolicy, {
        threadId: fullThreadId,
        isLegacyThread: true,
        scope: "full",
      });

      const splitPolicy = await queryPolicy(splitThreadId!);
      assert.deepEqual(splitPolicy, {
        threadId: splitThreadId,
        isLegacyThread: true,
        scope: "partial",
      });

      const missingPolicy = await queryPolicy("legacy-chat-missing-record");
      assert.deepEqual(missingPolicy, {
        threadId: "legacy-chat-missing-record",
        isLegacyThread: true,
        scope: "unavailable",
      });
    } finally {
      await pairedHandler.dispose();
      await fullDesktopHandler.dispose();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("strictly validates projectOverrides on preview and execute routes while preserving desktop auth boundaries", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-routes-proj-"));
    const baseDir = join(tempRoot, "state");
    const sourceDir = join(tempRoot, "legacy-backup");
    const projDir = join(tempRoot, "bound-project");
    mkdirSync(baseDir, { recursive: true });
    mkdirSync(projDir, { recursive: true });
    mkdirSync(join(sourceDir, "agent-sessions"), { recursive: true });
    writeFileSync(
      join(sourceDir, "agent-workspaces.json"),
      JSON.stringify({
        version: 2,
        workspaces: [{ id: "ws-1", name: "产品设计", slug: "design", projectRootPath: join(tempRoot, "missing") }],
      }),
    );
    writeFileSync(
      join(sourceDir, "agent-sessions.json"),
      JSON.stringify({
        version: 1,
        sessions: [{ id: "a1", title: "需求梳理", workspaceId: "ws-1", createdAt: 1700050000000 }],
      }),
    );
    writeFileSync(
      join(sourceDir, "agent-sessions", "a1.jsonl"),
      `${JSON.stringify({ type: "user", _createdAt: 1700050001000, message: { content: "hello" } })}\n`,
    );

    const readOnlyDesktopHandler = makeWebHandler(baseDir, {
      scopes: [AuthOrchestrationReadScope],
      subject: "desktop-bootstrap",
    });
    const fullDesktopHandler = makeWebHandler(baseDir, {
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      subject: "desktop-bootstrap",
    });
    const headers = {
      authorization: "Bearer desktop-token",
      "content-type": "application/json",
    };

    try {
      const post = (
        target: ReturnType<typeof makeWebHandler>,
        path: string,
        body: unknown,
      ) =>
        target.handler(
          new Request(`http://127.0.0.1${path}`, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
          }),
        );

      const invalidEnumRes = await post(fullDesktopHandler, "/api/xtwork/legacy-import/preview", {
        sourceDir,
        projectOverrides: [{ workspaceId: "ws-1", mode: "trust_all" }],
      });
      assert.equal(invalidEnumRes.status, 400);
      assert.equal(((await invalidEnumRes.json()) as { code?: string }).code, "invalid_project_target");

      const nullByteRes = await post(fullDesktopHandler, "/api/xtwork/legacy-import/preview", {
        sourceDir,
        projectOverrides: [{ workspaceId: "ws-1", mode: "bind_path", customPath: `${projDir}\0bad` }],
      });
      assert.equal(nullByteRes.status, 400);
      assert.equal(((await nullByteRes.json()) as { code?: string }).code, "invalid_project_target");

      const oversizedOverrides = Array.from({ length: 201 }, (_, idx) => ({
        workspaceId: `ws-${idx}`,
        mode: "keep_scratch",
      }));
      const oversizedRes = await post(fullDesktopHandler, "/api/xtwork/legacy-import/preview", {
        sourceDir,
        projectOverrides: oversizedOverrides,
      });
      assert.equal(oversizedRes.status, 400);
      assert.equal(((await oversizedRes.json()) as { code?: string }).code, "invalid_project_target");

      const validOverrides = [{ workspaceId: "ws-1", mode: "bind_path", customPath: projDir }];
      const previewRes = await post(fullDesktopHandler, "/api/xtwork/legacy-import/preview", {
        sourceDir,
        projectOverrides: validOverrides,
      });
      assert.equal(previewRes.status, 200);
      const preview = (await previewRes.json()) as {
        readonly previewFingerprint: string;
        readonly workspaces: ReadonlyArray<{ readonly workspaceId: string; readonly effectiveMode: string }>;
      };
      assert.equal(preview.workspaces.length, 1);
      assert.equal(preview.workspaces[0]?.effectiveMode, "create_bound");

      const forbiddenExec = await post(readOnlyDesktopHandler, "/api/xtwork/legacy-import/execute", {
        sourceDir,
        projectOverrides: validOverrides,
        expectedPreviewFingerprint: preview.previewFingerprint,
      });
      assert.equal(forbiddenExec.status, 403);

      const execRes = await post(fullDesktopHandler, "/api/xtwork/legacy-import/execute", {
        sourceDir,
        projectOverrides: validOverrides,
        expectedPreviewFingerprint: preview.previewFingerprint,
      });
      assert.equal(execRes.status, 200);
      const execJson = (await execRes.json()) as {
        readonly summary: { readonly imported: number; readonly projectsSynced: number };
      };
      assert.equal(execJson.summary.imported, 1);
      assert.equal(execJson.summary.projectsSynced, 1);
    } finally {
      await readOnlyDesktopHandler.dispose();
      await fullDesktopHandler.dispose();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("reports legacy skill counts, workspace-files, memory stats, and grouped attachment verification without leaking external paths", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-routes-assets-"));
    const baseDir = join(tempRoot, "state");
    const sourceDir = join(tempRoot, "legacy-backup");
    mkdirSync(baseDir, { recursive: true });
    mkdirSync(join(sourceDir, "conversations"), { recursive: true });
    mkdirSync(join(sourceDir, "agent-workspaces", "team-x", "skills", "s1"), { recursive: true });
    mkdirSync(join(sourceDir, "agent-workspaces", "team-x", "skills-inactive", "s2"), {
      recursive: true,
    });
    mkdirSync(join(sourceDir, "agent-workspaces", "team-x", "workspace-files"), { recursive: true });
    mkdirSync(join(sourceDir, "agent-workspaces", "team-x", "memory"), { recursive: true });

    writeFileSync(
      join(sourceDir, "agent-workspaces.json"),
      JSON.stringify([{ id: "wx", slug: "team-x", name: "产品团队" }]),
    );
    writeFileSync(
      join(sourceDir, "agent-workspaces", "team-x", "skills", "s1", "SKILL.md"),
      "---\nname: s1\ndescription: Skill one\n---\n",
    );
    writeFileSync(
      join(sourceDir, "agent-workspaces", "team-x", "skills-inactive", "s2", "SKILL.md"),
      "---\nname: s2\ndescription: Skill two\n---\n",
    );
    writeFileSync(
      join(sourceDir, "agent-workspaces", "team-x", "workspace-files", "spec.md"),
      "spec content",
    );
    writeFileSync(
      join(sourceDir, "agent-workspaces", "team-x", "memory", "MEMORY.md"),
      "memory notes",
    );
    writeFileSync(
      join(sourceDir, "agent-workspaces", "team-x", "mcp.json"),
      JSON.stringify({ mcpServers: { internalDocs: { command: "node" } } }),
    );
    writeFileSync(join(sourceDir, "automations.json"), JSON.stringify([{ id: "auto-1" }]));
    writeFileSync(
      join(sourceDir, "conversations.json"),
      JSON.stringify({
        version: 1,
        conversations: [{ id: "c-att", title: "附件核验会话", createdAt: 1700060000000 }],
      }),
    );
    writeFileSync(
      join(sourceDir, "conversations", "c-att.jsonl"),
      `${JSON.stringify({
        id: "m1",
        role: "user",
        content: "查看附件",
        createdAt: 1700060001000,
        attachments: [
          {
            id: "a1",
            filename: "secret-doc.pdf",
            localPath: "/Users/private/secret/folder/secret-doc.pdf",
          },
        ],
      })}\n`,
    );

    const handler = makeWebHandler(baseDir, {
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      subject: "desktop-bootstrap",
    });
    const headers = {
      authorization: "Bearer desktop-token",
      "content-type": "application/json",
    };

    try {
      const sourcesRes = await handler.handler(
        new Request("http://127.0.0.1/api/xtwork/legacy-import/sources", {
          method: "POST",
          headers,
          body: JSON.stringify({
            includeDefaultPaths: false,
            customDir: sourceDir,
            includeCalendarAndVault: false,
          }),
        }),
      );
      assert.equal(sourcesRes.status, 200);
      const sourcesJson = (await sourcesRes.json()) as {
        readonly sources: ReadonlyArray<{
          readonly skillCount?: number;
          readonly workspaceFilesCount?: number;
          readonly memoryFileCount?: number;
        }>;
      };
      assert.equal(sourcesJson.sources.length, 1);
      assert.equal(sourcesJson.sources[0]?.skillCount, 2);
      assert.equal(sourcesJson.sources[0]?.workspaceFilesCount, 1);
      assert.equal(sourcesJson.sources[0]?.memoryFileCount, 1);

      const previewRes = await handler.handler(
        new Request("http://127.0.0.1/api/xtwork/legacy-import/preview", {
          method: "POST",
          headers,
          body: JSON.stringify({ sourceDir }),
        }),
      );
      assert.equal(previewRes.status, 200);
      const previewJson = (await previewRes.json()) as {
        readonly attachmentVerification?: {
          readonly blockedExternal: number;
          readonly groups: ReadonlyArray<{
            readonly reason: string;
            readonly count: number;
            readonly items: ReadonlyArray<{ readonly filename: string; readonly detail: string }>;
          }>;
        };
        readonly legacyAssetsSummary?: {
          readonly skills: { readonly activeCount: number; readonly inactiveCount: number; readonly totalCount: number };
          readonly workspaceFilesTotalCount: number;
          readonly memoryTotalFiles: number;
          readonly notMigratedAssets: { readonly automationCount: number; readonly mcpServerCount: number };
        };
        readonly notMigratedNotes: ReadonlyArray<string>;
      };

      assert.equal(previewJson.attachmentVerification?.blockedExternal, 1);
      assert.equal(previewJson.attachmentVerification?.groups[0]?.reason, "blocked_external");
      assert.equal(
        previewJson.attachmentVerification?.groups[0]?.items[0]?.filename,
        "secret-doc.pdf",
      );
      assert.isFalse(
        JSON.stringify(previewJson.attachmentVerification).includes("/Users/private/secret/folder"),
      );
      assert.equal(previewJson.legacyAssetsSummary?.skills.activeCount, 1);
      assert.equal(previewJson.legacyAssetsSummary?.skills.inactiveCount, 1);
      assert.equal(previewJson.legacyAssetsSummary?.skills.totalCount, 2);
      assert.equal(previewJson.legacyAssetsSummary?.workspaceFilesTotalCount, 1);
      assert.equal(previewJson.legacyAssetsSummary?.memoryTotalFiles, 1);
      assert.equal(previewJson.legacyAssetsSummary?.notMigratedAssets.automationCount, 1);
      assert.equal(previewJson.legacyAssetsSummary?.notMigratedAssets.mcpServerCount, 1);
      assert.isTrue(previewJson.notMigratedNotes.some((note) => note.includes("workspace-files/")));
    } finally {
      await handler.dispose();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("redacts Windows attachment paths in verification detail and ignores symlinked .claude memory directories", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-legacy-p2-1-p2-2-"));
    const baseDir = join(tempRoot, "base");
    const sourceDir = join(tempRoot, "legacy");
    const outsideDir = join(tempRoot, "outside-claude");
    mkdirSync(join(outsideDir, "memory"), { recursive: true });
    writeFileSync(join(outsideDir, "memory", "MEMORY.md"), "# External secret memory\n");
    writeFileSync(join(outsideDir, "memory", "extra.md"), "Secret note");

    mkdirSync(join(sourceDir, "conversations"), { recursive: true });
    mkdirSync(join(sourceDir, "agent-workspaces", "ws-link"), { recursive: true });
    symlinkSync(outsideDir, join(sourceDir, "agent-workspaces", "ws-link", ".claude"), "dir");

    writeFileSync(
      join(sourceDir, "conversations.json"),
      JSON.stringify({
        conversations: [{ id: "c-win", title: "Windows 路径脱敏", createdAt: 1700060000000 }],
      }),
    );
    writeFileSync(
      join(sourceDir, "conversations", "c-win.jsonl"),
      `${JSON.stringify({
        id: "m-win",
        role: "user",
        content: "检查附件",
        createdAt: 1700060001000,
        attachments: [
          {
            id: "a-win",
            filename: "C:\\Users\\Alice\\Private\\secret-report.pdf",
            localPath: "C:\\Users\\Alice\\Private\\secret-report.pdf",
          },
        ],
      })}\n`,
    );

    const handler = makeWebHandler(baseDir, {
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      subject: "desktop-bootstrap",
    });
    const headers = {
      authorization: "Bearer desktop-token",
      "content-type": "application/json",
    };

    try {
      const previewRes = await handler.handler(
        new Request("http://127.0.0.1/api/xtwork/legacy-import/preview", {
          method: "POST",
          headers,
          body: JSON.stringify({ sourceDir }),
        }),
      );
      assert.equal(previewRes.status, 200);
      const previewJson = (await previewRes.json()) as {
        readonly attachmentVerification?: {
          readonly blockedExternal: number;
          readonly groups: ReadonlyArray<{
            readonly items: ReadonlyArray<{ readonly filename: string; readonly detail: string }>;
          }>;
        };
        readonly legacyAssetsSummary?: {
          readonly memoryTotalFiles: number;
        };
      };

      assert.equal(previewJson.attachmentVerification?.blockedExternal, 1);
      const item = previewJson.attachmentVerification?.groups[0]?.items[0];
      assert.equal(item?.filename, "secret-report.pdf");
      assert.isTrue(item?.detail.includes("secret-report.pdf"));
      assert.isFalse(item?.detail.includes("C:\\"));
      assert.isFalse(item?.detail.includes("Alice"));
      assert.isFalse(JSON.stringify(previewJson.attachmentVerification).includes("C:\\\\Users"));
      assert.equal(previewJson.legacyAssetsSummary?.memoryTotalFiles, 0);
    } finally {
      await handler.dispose();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
