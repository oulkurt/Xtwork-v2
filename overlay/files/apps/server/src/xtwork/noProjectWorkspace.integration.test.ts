import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { CommandId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { makeRestoreMissingWorktree } from "../workspace/restoreMissingWorktree.ts";
import {
  buildCodingAgentDelegationInstructions,
  validateDelegationWorkspace,
} from "./codingAgentDelegation.ts";
import { findScratchLocalFile, hasScratchScaffold } from "./scratchDirectory.ts";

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

const makeHarness = (baseDir: string, mode: "web" | "desktop" = "web") =>
  ManagedProjectFolders.layer.pipe(
    Layer.provideMerge(RuntimeLayer.layerProjectService),
    Layer.provideMerge(layerEnrichment),
    Layer.provideMerge(WorkspacePaths.layer),
    Layer.provideMerge(layerGitWorkflow),
    Layer.provideMerge(layerRealGit),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(
      mode === "web"
        ? ServerConfig.layerTest(baseDir, baseDir)
        : Layer.effect(
            ServerConfig.ServerConfig,
            Effect.map(ServerConfig.ServerConfig, (cfg) => ({ ...cfg, mode })),
          ).pipe(Layer.provide(ServerConfig.layerTest(baseDir, baseDir))),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

describe("no-project workspace integration", () => {
  it.effect("defaults new desktop installs to Documents/Xtwork via XTWORK_DOCUMENTS_DIR", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-desktop-docs-" });
      const baseDir = path.join(root, "AppData", "Xtwork-v2");
      const docsDir = path.join(root, "D_Drive", "Documents");
      yield* fs.makeDirectory(baseDir, { recursive: true });
      yield* fs.makeDirectory(docsDir, { recursive: true });

      yield* Effect.gen(function* () {
        const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
        const activeRoot = Option.getOrThrow(yield* folders.scratchRoot);
        assert.equal(activeRoot, path.resolve(docsDir, "Xtwork"));

        const { projectId } = yield* folders.ensureScratchProject;
        const threadDir = Option.getOrThrow(
          yield* folders.folderForThread({
            projectId,
            threadId: ThreadId.make("thread-docs-12345678"),
            text: "季度财报汇总并导出表格",
          }),
        );
        assert.equal(path.dirname(path.dirname(threadDir)), activeRoot);
        assert.match(path.basename(path.dirname(threadDir)), /^\d{4}-\d{2}-\d{2}$/);
        assert.match(path.basename(threadDir), /^季度财报汇总并导出表格-/);
        assert.isTrue(yield* hasScratchScaffold(threadDir, fs, path));
      }).pipe(
        Effect.provide(makeHarness(baseDir, "desktop")),
        Effect.provideService(HostProcess.Environment, { XTWORK_DOCUMENTS_DIR: docsDir }),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("hot-switches scratchDirectory without duplicating No project and keeps old roots managed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-hotswitch-" });
      const baseDir = path.join(root, "base");
      const dirA = path.join(root, "DriveD", "XtworkA");
      const dirB = path.join(root, "DriveE", "XtworkB");
      yield* fs.makeDirectory(baseDir, { recursive: true });

      yield* Effect.gen(function* () {
        const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
        const projects = yield* ProjectService.ProjectService;
        const settings = yield* ServerSettings.ServerSettingsService;

        const { projectId: initialId } = yield* folders.ensureScratchProject;
        const oldThreadFolder = Option.getOrThrow(
          yield* folders.folderForThread({
            projectId: initialId,
            threadId: ThreadId.make("thread-old-11111111"),
            text: "旧目录会话",
          }),
        );
        assert.equal(path.dirname(path.dirname(oldThreadFolder)), path.resolve(baseDir, "scratch"));

        const updatedA = yield* settings.updateSettings({ scratchDirectory: dirA });
        assert.isTrue(updatedA.scratchDirectoryPromptDismissed);
        yield* folders.syncScratchProjectRoot!;

        const { projectId: afterSwitchA } = yield* folders.ensureScratchProject;
        assert.equal(afterSwitchA, initialId);
        const snapA = yield* projects.snapshot;
        assert.equal(snapA.projects.length, 1);
        assert.equal(snapA.projects[0]?.workspaceRoot, path.resolve(dirA));

        const threadFolderA = Option.getOrThrow(
          yield* folders.folderForThread({
            projectId: initialId,
            threadId: ThreadId.make("thread-newa-22222222"),
            text: "新目录D盘分析",
          }),
        );
        assert.equal(path.dirname(path.dirname(threadFolderA)), path.resolve(dirA));
        assert.isTrue(yield* hasScratchScaffold(threadFolderA, fs, path));

        const updatedB = yield* settings.updateSettings({ scratchDirectory: dirB });
        assert.deepEqual(updatedB.previousScratchDirectories, [dirA]);
        yield* folders.syncScratchProjectRoot!;

        const allRoots = yield* folders.allScratchRoots!;
        assert.include(allRoots, path.resolve(dirB));
        assert.include(allRoots, path.resolve(dirA));
        assert.include(allRoots, path.resolve(baseDir, "scratch"));
        assert.isTrue(yield* folders.isScratchProject(initialId));

        const delegationOnOld = validateDelegationWorkspace({
          isolation: "worktree",
          projectWorkspaceRoot: path.resolve(dirB),
          parentWorktreePath: threadFolderA,
          isScratchProject: true,
          scratchRoot: path.resolve(dirB),
          scratchRoots: allRoots,
          hasValidGitHead: false,
        });
        assert.isFalse(delegationOnOld.allowed);
        if (!delegationOnOld.allowed) {
          assert.equal(delegationOnOld.reason, "scratch_worktree_unsupported");
        }

        const instructions = buildCodingAgentDelegationInstructions({
          codingAgent: { mode: "provider", instanceId: ProviderInstanceId.make("codex") },
          callerInstanceId: ProviderInstanceId.make("xtworkPi"),
          threadId: ThreadId.make("thread-newa-22222222"),
          workspaceKind: "scratch",
        });
        assert.include(instructions, "outputs/");
        assert.include(instructions, "work/");
        assert.include(instructions, "tmp/");
      }).pipe(Effect.provide(makeHarness(baseDir, "web")));
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("recreates deleted dated scratch folder together with outputs/work/tmp scaffold", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-restore-" });
      const baseDir = path.join(root, "base");
      const customRoot = path.join(root, "CustomDrive", "Xtwork");
      yield* fs.makeDirectory(baseDir, { recursive: true });

      yield* Effect.gen(function* () {
        const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* settings.updateSettings({ scratchDirectory: customRoot });
        const { projectId } = yield* folders.ensureScratchProject;
        const folder = Option.getOrThrow(
          yield* folders.folderForThread({
            projectId,
            threadId: ThreadId.make("thread-restore-99999999"),
            text: "恢复目录测试",
          }),
        );
        assert.isUndefined(yield* findScratchLocalFile(folder, fs, path));

        yield* fs.remove(folder, { recursive: true });
        assert.isFalse(yield* fs.exists(folder));

        const restore = yield* makeRestoreMissingWorktree;
        yield* restore({
          id: ThreadId.make("thread-restore-99999999"),
          projectId,
          branch: null,
          worktreePath: folder,
        });
        assert.isTrue(yield* hasScratchScaffold(folder, fs, path));
      }).pipe(Effect.provide(makeHarness(baseDir, "web")));
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("rejects custom scratchDirectory inside a Git repository", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-git-reject-" });
      const baseDir = path.join(root, "base");
      const repoDir = path.join(root, "repo");
      yield* fs.makeDirectory(baseDir, { recursive: true });
      yield* fs.makeDirectory(repoDir, { recursive: true });
      const runner = yield* ProcessRunner.ProcessRunner;
      yield* runner.run({ command: "git", args: ["-C", repoDir, "init", "--quiet"] });

      yield* Effect.gen(function* () {
        const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* settings.updateSettings({ scratchDirectory: path.join(repoDir, "nested-scratch") });
        assert.isTrue(Option.isNone(yield* folders.scratchRoot));
        const err = yield* Effect.flip(folders.ensureScratchProject);
        assert.equal(err._tag, "ScratchUnavailableError");
        assert.include(err.message, "Git");
      }).pipe(Effect.provide(makeHarness(baseDir, "web")));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
        ),
      ),
    ),
  );
});
