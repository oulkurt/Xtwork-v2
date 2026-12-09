import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  buildScratchThreadFolderName,
  buildScratchThreadSlug,
  buildScratchWorkspacePrompt,
  ensureScratchScaffold,
  findScratchLocalFile,
  formatLocalDateFolder,
  hasScratchScaffold,
  isScratchThreadFolder,
  managedScratchDirectories,
  resolveDefaultScratchDirectory,
  resolveScratchDirectory,
} from "./scratchDirectory.ts";

describe("scratchDirectory", () => {
  it.effect("resolves desktop default under Documents/Xtwork and web default under baseDir/scratch", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      assert.equal(
        resolveDefaultScratchDirectory({
          baseDir: "/app/data",
          mode: "desktop",
          home: "/Users/alice",
          documentsDir: "/Volumes/Data/Documents",
          path,
        }),
        path.resolve("/Volumes/Data/Documents", "Xtwork"),
      );
      assert.equal(
        resolveDefaultScratchDirectory({
          baseDir: "/app/data",
          mode: "desktop",
          home: "/Users/alice",
          path,
        }),
        path.resolve("/Users/alice/Documents", "Xtwork"),
      );
      assert.equal(
        resolveDefaultScratchDirectory({
          baseDir: "/app/data",
          mode: "web",
          home: "/Users/alice",
          path,
        }),
        path.resolve("/app/data", "scratch"),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("validates custom scratch directory and rejects relative paths or filesystem roots", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      assert.equal(
        resolveScratchDirectory("", "/Users/alice/Documents/Xtwork", path, "/Users/alice"),
        "/Users/alice/Documents/Xtwork",
      );
      assert.equal(
        resolveScratchDirectory("~/MyWorkspace", "/Users/alice/Documents/Xtwork", path, "/Users/alice"),
        path.resolve("/Users/alice/MyWorkspace"),
      );
      assert.isNull(
        resolveScratchDirectory("relative/path", "/Users/alice/Documents/Xtwork", path, "/Users/alice"),
      );
      assert.isNull(
        resolveScratchDirectory("/", "/Users/alice/Documents/Xtwork", path, "/Users/alice"),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("recognizes both dated 2-level folders and legacy 1-level folders while skipping date containers", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const roots = managedScratchDirectories({
        settings: {
          scratchDirectory: "/data/xtwork",
          previousScratchDirectories: ["/old/xtwork"],
        },
        defaultDir: "/Users/alice/Documents/Xtwork",
        legacyDir: "/app/data/scratch",
        path,
        home: "/Users/alice",
      });
      assert.isTrue(isScratchThreadFolder("/data/xtwork/2026-12-08/周报-a1b2c3d4", roots, path));
      assert.isTrue(isScratchThreadFolder("/old/xtwork/2026-12-07/chat-12345678", roots, path));
      assert.isTrue(isScratchThreadFolder("/app/data/scratch/2026-11-19-hello-434c82cf", roots, path));
      assert.isFalse(isScratchThreadFolder("/data/xtwork/2026-12-08", roots, path));
      assert.isFalse(isScratchThreadFolder("/data/xtwork/2026-12-08/demo/nested", roots, path));
      assert.isFalse(isScratchThreadFolder("/other/2026-12-08/demo", roots, path));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("builds safe Unicode slugs for Chinese, accented Latin, URLs, and Windows reserved names", () => {
    assert.equal(buildScratchThreadSlug("帮我整理Q4季度财务周报"), "帮我整理q4季度财务周报");
    assert.equal(buildScratchThreadSlug("tìm kiếm skill"), "tim-kiem-skill");
    assert.equal(buildScratchThreadSlug("CON"), "");
    assert.equal(buildScratchThreadSlug("NUL."), "");
    assert.equal(buildScratchThreadSlug("COM1"), "");
    assert.equal(buildScratchThreadFolderName("CON", "abcd1234"), "chat-abcd1234");
    assert.equal(buildScratchThreadFolderName("周报总结...", "abcd1234"), "周报总结-abcd1234");
    assert.equal(buildScratchThreadSlug("https://github.com/org/repo/issues/1"), "github-com-org-repo-issu");
    assert.isAtMost(Array.from(buildScratchThreadSlug("非常长的中文标题".repeat(10))).length, 24);
    assert.match(formatLocalDateFolder(DateTime.makeUnsafe("2026-12-08T12:00:00Z")), /^2026-12-08$/);
  });

  it.effect("creates outputs/work/tmp scaffold and distinguishes empty scaffold from user files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-scaffold-" });
      const folder = path.join(root, "2026-12-08", "demo-abcd1234");

      assert.isFalse(yield* hasScratchScaffold(folder, fs, path));
      yield* ensureScratchScaffold(folder, fs, path);
      assert.isTrue(yield* hasScratchScaffold(folder, fs, path));
      assert.isUndefined(yield* findScratchLocalFile(folder, fs, path));

      yield* fs.makeDirectory(path.join(folder, "work", "node_modules"), { recursive: true });
      assert.isUndefined(yield* findScratchLocalFile(folder, fs, path));

      yield* fs.writeFileString(path.join(folder, "outputs", "report.md"), "# Report\n");
      assert.equal(yield* findScratchLocalFile(folder, fs, path), "outputs/report.md");

      const prompt = buildScratchWorkspacePrompt({
        cwd: folder,
        scratchRoot: root,
        hasScaffold: true,
        path,
      });
      assert.include(prompt, path.join(folder, "outputs"));
      assert.include(prompt, path.join(folder, "work"));
      assert.include(prompt, path.join(folder, "tmp"));
      assert.include(prompt, "不要擅自创建报告");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
