// @effect-diagnostics nodeBuiltinImport:off
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { LaunchEditorInput } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import type { ExternalLauncher } from "../process/externalLauncher.ts";
import { makeSkillsService } from "./skillsService.ts";

function writeSkill(dir: string, name: string, description: string, body = "# Workflow\n\nStep 1.\n") {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}`,
    "utf8",
  );
}

it.layer(NodeServices.layer)("XtworkSkills service", (it) => {
  it.effect("reconciles active-skills on boot and after toggles, folder switches, create, and delete", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "xtwork-skills-svc-"));
      try {
        const baseDir = join(root, "base");
        const homeDir = join(root, "home");
        const bundledDir = join(root, "bundled", "skills");
        writeSkill(join(bundledDir, "pdf"), "pdf", "Bundled PDF");
        writeSkill(join(homeDir, ".codebuddy", "skills", "wb-helper"), "wb-helper", "WorkBuddy helper");

        const launched: LaunchEditorInput[] = [];
        const fakeLauncher = {
          launchEditor: (input: LaunchEditorInput) =>
            Effect.sync(() => {
              launched.push(input);
            }),
        } as unknown as ExternalLauncher["Service"];

        const service = yield* makeSkillsService({
          baseDir,
          bundledSkillsDir: bundledDir,
          homeDir,
          externalLauncher: fakeLauncher,
        });

        expect(readdirSync(service.activeSkillsDir).sort()).toEqual(["pdf", "wb-helper"]);

        const afterDisable = yield* service.setSkillEnabled("bundled:pdf", false);
        expect(afterDisable.enabledCount).toBe(1);
        expect(readdirSync(service.activeSkillsDir)).toEqual(["wb-helper"]);

        const afterDisableFolder = yield* service.updateConfig({
          folders: { workbuddy: false },
        });
        expect(afterDisableFolder.enabledCount).toBe(0);
        expect(readdirSync(service.activeSkillsDir)).toEqual([]);
        expect(existsSync(join(homeDir, ".codebuddy", "skills", "wb-helper", "SKILL.md"))).toBe(true);

        const created = yield* service.createPersonalSkill({
          name: "My Deploy",
          content: "---\nname: my-deploy\ndescription: Deploy checklist\n---\n\nRun checks.\n",
        });
        expect(created.skill.id).toBe("personal:my-deploy");
        expect(created.skill.content).toBe("Run checks.");
        expect(readdirSync(service.activeSkillsDir)).toEqual(["my-deploy"]);

        const deleteBundledExit = yield* service.deleteSkill("bundled:pdf").pipe(Effect.flip);
        expect(deleteBundledExit.status).toBe(403);
        expect(existsSync(join(bundledDir, "pdf", "SKILL.md"))).toBe(true);

        const deleted = yield* service.deleteSkill("personal:my-deploy");
        expect(deleted.deletedId).toBe("personal:my-deploy");
        expect(readdirSync(service.activeSkillsDir)).toEqual([]);

        const opened = yield* service.openPersonalFolder();
        expect(opened).toEqual({ opened: true, path: service.personalDir });
        expect(launched).toEqual([{ editor: "file-manager", cwd: service.personalDir }]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }),
  );

  it.effect("enforces Copy-on-Write when accepting or auto-saving updates targeting external or bundled skills", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "xtwork-skills-cow-"));
      try {
        const baseDir = join(root, "base");
        const homeDir = join(root, "home");
        const bundledDir = join(root, "bundled", "skills");
        const externalDir = join(homeDir, ".claude", "skills", "release-check");
        const originalExternalContent =
          "---\nname: release-check\ndescription: Original external\n---\n\nExternal body.\n";
        mkdirSync(externalDir, { recursive: true });
        writeFileSync(join(externalDir, "SKILL.md"), originalExternalContent, "utf8");

        const service = yield* makeSkillsService({
          baseDir,
          bundledSkillsDir: bundledDir,
          homeDir,
        });

        const initial = yield* service.getSnapshot();
        const externalSkill = initial.skills.find((item) => item.name === "release-check");
        expect(externalSkill?.source).toBe("claude-code");

        const pending = yield* service.upsertSuggestion({
          id: "sug-cow-1",
          threadId: "thread-cow",
          runId: "run-1",
          status: "pending",
          action: "update",
          skillName: "release-check",
          skillDescription: "Improved release check",
          reasoning: "Added verification step",
          content:
            "---\nname: release-check\ndescription: Improved release check\n---\n\nNew personal copy.\n",
          targetSkillId: externalSkill!.id,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        });
        expect(pending.status).toBe("pending");

        const accepted = yield* service.acceptSuggestion("sug-cow-1");
        expect(accepted.suggestion.status).toBe("updated");
        expect(accepted.suggestion.savedPath).toBe(
          join(service.personalDir, "release-check", "SKILL.md"),
        );

        expect(readFileSync(join(externalDir, "SKILL.md"), "utf8")).toBe(originalExternalContent);

        const activeSkill = accepted.snapshot.skills.find((item) => item.name === "release-check");
        expect(activeSkill?.source).toBe("personal");
        expect(activeSkill?.id).toBe("personal:release-check");
        expect(accepted.snapshot.totalCount).toBe(1);

        const dismissedTarget = yield* service.upsertSuggestion({
          id: "sug-dismiss-1",
          threadId: "thread-cow",
          runId: "run-2",
          status: "pending",
          action: "create",
          skillName: "extra-skill",
          skillDescription: "Extra",
          reasoning: "Reason",
          content: "---\nname: extra-skill\ndescription: Extra\n---\nBody\n",
          createdAt: "2026-01-01T00:01:00.000Z",
          updatedAt: "2026-01-01T00:01:00.000Z",
        });
        const dismissed = yield* service.dismissSuggestion(dismissedTarget.id);
        expect(dismissed.suggestion.status).toBe("dismissed");

        const latest = yield* service.getLatestSuggestionForThread("thread-cow");
        expect(latest?.id).toBe("sug-dismiss-1");
        expect(latest?.status).toBe("dismissed");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }),
  );

  it.effect("publishes stream events and persists extraction cursors across service restarts", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "xtwork-skills-events-"));
      try {
        const baseDir = join(root, "base");
        const homeDir = join(root, "home");

        const service = yield* makeSkillsService({ baseDir, homeDir });
        const collectorFiber = yield* service
          .subscribeEvents()
          .pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped);

        yield* Effect.yieldNow;
        yield* service.createPersonalSkill({
          name: "stream-test",
          content: "---\nname: stream-test\ndescription: Event test\n---\n\nBody.\n",
        });

        const received = yield* Fiber.join(collectorFiber);
        expect([...received].map((event) => event.type)).toEqual(["skills_changed"]);

        yield* service.recordExtractionCursor({
          threadId: "thread-cursor-1",
          lastAnalyzedToolCallCount: 12,
          lastRunId: "run-12",
          updatedAt: "2026-01-01T00:00:00.000Z",
        });

        const reloaded = yield* makeSkillsService({ baseDir, homeDir });
        const cursor = yield* reloaded.getExtractionCursor("thread-cursor-1");
        expect(cursor?.lastAnalyzedToolCallCount).toBe(12);
        expect(cursor?.lastRunId).toBe("run-12");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }).pipe(Effect.scoped),
  );

  it.effect("preserves external target when active-skills is pre-symlinked before service boot", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "xtwork-skills-svc-symlink-"));
      try {
        const baseDir = join(root, "base");
        const homeDir = join(root, "home");
        const bundledDir = join(root, "bundled", "skills");
        const externalDir = join(root, "external-important");
        mkdirSync(externalDir, { recursive: true });
        writeFileSync(join(externalDir, "secret.txt"), "keep-intact", "utf8");
        writeSkill(join(bundledDir, "coach"), "coach", "Coach skill");

        const piDir = join(baseDir, "runtime", "pi");
        mkdirSync(piDir, { recursive: true });
        symlinkSync(
          externalDir,
          join(piDir, "active-skills"),
          process.platform === "win32" ? "junction" : "dir",
        );

        const service = yield* makeSkillsService({
          baseDir,
          bundledSkillsDir: bundledDir,
          homeDir,
        });

        expect(lstatSync(service.activeSkillsDir).isSymbolicLink()).toBe(false);
        expect(lstatSync(service.activeSkillsDir).isDirectory()).toBe(true);
        expect(readdirSync(service.activeSkillsDir)).toEqual(["coach"]);
        expect(readFileSync(join(externalDir, "secret.txt"), "utf8")).toBe("keep-intact");

        yield* service.setSkillEnabled("bundled:coach", false);
        expect(readdirSync(service.activeSkillsDir)).toEqual([]);
        expect(readFileSync(join(externalDir, "secret.txt"), "utf8")).toBe("keep-intact");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }),
  );

  it.effect("returns 409 SKILL_ALREADY_EXISTS on duplicate createPersonalSkill and allocates non-colliding CoW shadow directory", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "xtwork-skills-cow-collide-"));
      try {
        const baseDir = join(root, "base");
        const homeDir = join(root, "home");
        const personalDir = join(baseDir, "skills");
        const personalOriginal =
          "---\nname: my-tool\ndescription: Unrelated personal skill\n---\n\nPersonal body v1.\n";
        mkdirSync(join(personalDir, "my-tool"), { recursive: true });
        writeFileSync(join(personalDir, "my-tool", "SKILL.md"), personalOriginal, "utf8");

        const externalDir = join(homeDir, ".claude", "skills", "my_tool");
        const externalOriginal =
          "---\nname: my_tool\ndescription: External underscore skill\n---\n\nExternal body.\n";
        mkdirSync(externalDir, { recursive: true });
        writeFileSync(join(externalDir, "SKILL.md"), externalOriginal, "utf8");

        const service = yield* makeSkillsService({ baseDir, homeDir });

        const dupError = yield* service
          .createPersonalSkill({
            name: "my-tool",
            content: "---\nname: my-tool\ndescription: Overwrite attempt\n---\n\nNew body.\n",
          })
          .pipe(Effect.flip);
        expect(dupError.status).toBe(409);
        expect(dupError.code).toBe("SKILL_ALREADY_EXISTS");
        expect(readFileSync(join(personalDir, "my-tool", "SKILL.md"), "utf8")).toBe(
          personalOriginal,
        );

        const snapshotBefore = yield* service.getSnapshot();
        const externalSkill = snapshotBefore.skills.find((item) => item.name === "my_tool");
        expect(externalSkill?.source).toBe("claude-code");

        yield* service.upsertSuggestion({
          id: "sug-cow-collide",
          threadId: "thread-collide",
          runId: "run-1",
          status: "pending",
          action: "update",
          skillName: "my_tool",
          skillDescription: "Updated underscore skill",
          reasoning: "Improved steps",
          content:
            "---\nname: my_tool\ndescription: Updated underscore skill\n---\n\nShadowed copy.\n",
          targetSkillId: externalSkill!.id,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        });

        const accepted = yield* service.acceptSuggestion("sug-cow-collide");
        expect(accepted.suggestion.savedPath).toBe(join(personalDir, "my-tool-2", "SKILL.md"));
        expect(readFileSync(join(personalDir, "my-tool", "SKILL.md"), "utf8")).toBe(
          personalOriginal,
        );
        expect(readFileSync(join(externalDir, "SKILL.md"), "utf8")).toBe(externalOriginal);
        expect(accepted.snapshot.skills.find((s) => s.name === "my-tool")?.id).toBe(
          "personal:my-tool",
        );
        expect(accepted.snapshot.skills.find((s) => s.name === "my_tool")?.id).toBe(
          "personal:my-tool-2",
        );
        expect(readdirSync(service.activeSkillsDir).length).toBe(2);

        const autoUpdated = yield* service.autoSaveExtractedSkill({
          id: "sug-cow-collide-2",
          threadId: "thread-collide",
          runId: "run-2",
          action: "update",
          skillName: "my_tool",
          skillDescription: "Second update",
          reasoning: "Update personal shadow in place",
          content:
            "---\nname: my_tool\ndescription: Second update\n---\n\nShadowed copy v2.\n",
          targetSkillId: "personal:my-tool-2",
        });
        expect(autoUpdated.suggestion.savedPath).toBe(join(personalDir, "my-tool-2", "SKILL.md"));
        expect(readFileSync(join(personalDir, "my-tool", "SKILL.md"), "utf8")).toBe(
          personalOriginal,
        );
        expect(readFileSync(join(personalDir, "my-tool-2", "SKILL.md"), "utf8")).toContain(
          "Shadowed copy v2.",
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }),
  );

  it.effect("preserves unrelated personal my-tool when updating imported my_tool with normalized name my-tool", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "xtwork-skills-norm-name-"));
      try {
        const baseDir = join(root, "base");
        const homeDir = join(root, "home");
        const personalDir = join(baseDir, "skills");
        const personalOriginal =
          "---\nname: my-tool\ndescription: Original personal my-tool\n---\n\nKeep personal intact.\n";
        mkdirSync(join(personalDir, "my-tool"), { recursive: true });
        writeFileSync(join(personalDir, "my-tool", "SKILL.md"), personalOriginal, "utf8");

        const importedDir = join(homeDir, ".agents", "skills", "my_tool");
        const importedOriginal =
          "---\nname: my_tool\ndescription: Imported underscore tool\n---\n\nOriginal imported.\n";
        mkdirSync(importedDir, { recursive: true });
        writeFileSync(join(importedDir, "SKILL.md"), importedOriginal, "utf8");

        const service = yield* makeSkillsService({ baseDir, homeDir });
        const initial = yield* service.getSnapshot();
        const importedSkill = initial.skills.find((item) => item.name === "my_tool");
        expect(importedSkill?.source).toBe("agents");

        yield* service.upsertSuggestion({
          id: "sug-norm-1",
          threadId: "thread-norm",
          runId: "run-1",
          status: "pending",
          action: "update",
          skillName: "my-tool",
          skillDescription: "Normalized imported update",
          reasoning: "Normalized slug from author",
          content:
            "---\nname: my-tool\ndescription: Normalized imported update\n---\n\nShadow body 1.\n",
          targetSkillId: importedSkill!.id,
          targetSkillPath: importedSkill!.path,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        });

        const accepted = yield* service.acceptSuggestion("sug-norm-1");
        expect(accepted.suggestion.savedPath).toBe(join(personalDir, "my-tool-2", "SKILL.md"));
        expect(accepted.suggestion.skillName).toBe("my_tool");
        expect(readFileSync(join(personalDir, "my-tool", "SKILL.md"), "utf8")).toBe(
          personalOriginal,
        );
        expect(readFileSync(join(personalDir, "my-tool-2", "SKILL.md"), "utf8")).toContain(
          "Shadow body 1.",
        );
        expect(readFileSync(join(importedDir, "SKILL.md"), "utf8")).toBe(importedOriginal);

        const personalShadowAfterFirst = accepted.snapshot.skills.find(
          (item) => item.id === "personal:my-tool-2",
        );
        expect(personalShadowAfterFirst?.name).toBe("my_tool");
        expect(accepted.snapshot.skills.some((item) => item.id === "personal:my-tool")).toBe(true);
        const activeDirsAfterFirst = readdirSync(service.activeSkillsDir);
        const activeBodiesAfterFirst = activeDirsAfterFirst.map((entry) =>
          readFileSync(join(service.activeSkillsDir, entry, "SKILL.md"), "utf8"),
        );
        expect(activeBodiesAfterFirst.some((body) => body.includes("Keep personal intact."))).toBe(
          true,
        );
        expect(activeBodiesAfterFirst.some((body) => body.includes("Shadow body 1."))).toBe(true);

        const autoSaved = yield* service.autoSaveExtractedSkill({
          id: "sug-norm-2",
          threadId: "thread-norm",
          runId: "run-2",
          action: "update",
          skillName: "my-tool",
          skillDescription: "Normalized auto save",
          reasoning: "Second update targets established personal shadow in place",
          content:
            "---\nname: my-tool\ndescription: Normalized auto save\n---\n\nShadow body 2.\n",
          targetSkillId: importedSkill!.id,
          targetSkillPath: importedSkill!.path,
        });
        expect(autoSaved.suggestion.savedPath).toBe(join(personalDir, "my-tool-2", "SKILL.md"));
        expect(autoSaved.suggestion.skillName).toBe("my_tool");
        expect(readFileSync(join(personalDir, "my-tool", "SKILL.md"), "utf8")).toBe(
          personalOriginal,
        );
        expect(readFileSync(join(personalDir, "my-tool-2", "SKILL.md"), "utf8")).toContain(
          "Shadow body 2.",
        );
        expect(existsSync(join(personalDir, "my-tool-3"))).toBe(false);
        const activeDirsAfterSecond = readdirSync(service.activeSkillsDir);
        const activeBodiesAfterSecond = activeDirsAfterSecond.map((entry) =>
          readFileSync(join(service.activeSkillsDir, entry, "SKILL.md"), "utf8"),
        );
        expect(activeBodiesAfterSecond.some((body) => body.includes("Shadow body 2."))).toBe(true);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }),
  );

  it.effect("updates established personal shadow in place when two pending suggestions target the same imported skill", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "xtwork-skills-two-pending-"));
      try {
        const baseDir = join(root, "base");
        const homeDir = join(root, "home");
        const personalDir = join(baseDir, "skills");
        const importedDir = join(homeDir, ".agents", "skills", "release");
        mkdirSync(importedDir, { recursive: true });
        writeFileSync(
          join(importedDir, "SKILL.md"),
          "---\nname: release\ndescription: Imported release\n---\n\nOriginal release.\n",
          "utf8",
        );

        const service = yield* makeSkillsService({ baseDir, homeDir });
        const initial = yield* service.getSnapshot();
        const importedRelease = initial.skills.find((item) => item.name === "release");
        expect(importedRelease?.source).toBe("agents");

        yield* service.upsertSuggestion({
          id: "sug-rel-1",
          threadId: "thread-rel",
          runId: "run-1",
          status: "pending",
          action: "update",
          skillName: "release",
          skillDescription: "First release update",
          reasoning: "First pass",
          content: "---\nname: release\ndescription: First release update\n---\n\nFirst body.\n",
          targetSkillId: importedRelease!.id,
          targetSkillPath: importedRelease!.path,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        });
        yield* service.upsertSuggestion({
          id: "sug-rel-2",
          threadId: "thread-rel",
          runId: "run-2",
          status: "pending",
          action: "update",
          skillName: "release",
          skillDescription: "Second release update",
          reasoning: "Second pass",
          content: "---\nname: release\ndescription: Second release update\n---\n\nSecond body.\n",
          targetSkillId: importedRelease!.id,
          targetSkillPath: importedRelease!.path,
          createdAt: "2026-01-01T00:01:00.000Z",
          updatedAt: "2026-01-01T00:01:00.000Z",
        });

        const first = yield* service.acceptSuggestion("sug-rel-1");
        expect(first.suggestion.savedPath).toBe(join(personalDir, "release", "SKILL.md"));
        expect(
          readFileSync(join(service.activeSkillsDir, "release", "SKILL.md"), "utf8"),
        ).toContain("First body.");

        const second = yield* service.acceptSuggestion("sug-rel-2");
        expect(second.suggestion.status).toBe("updated");
        expect(second.suggestion.savedPath).toBe(join(personalDir, "release", "SKILL.md"));
        expect(second.snapshot.skills.map((item) => item.id)).toEqual(["personal:release"]);
        expect(
          readdirSync(personalDir, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name),
        ).toEqual(["release"]);
        expect(
          readFileSync(join(service.activeSkillsDir, "release", "SKILL.md"), "utf8"),
        ).toContain("Second body.");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }),
  );

  it.effect("preserves companion scripts when an imported folder is disabled before accept, and returns 409 when deleted from disk", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "xtwork-skills-stale-target-"));
      try {
        const baseDir = join(root, "base");
        const homeDir = join(root, "home");

        const importedDir = join(homeDir, ".agents", "skills", "deploy-scripted");
        mkdirSync(join(importedDir, "scripts"), { recursive: true });
        writeSkill(importedDir, "deploy-scripted", "Imported scripted deploy");
        const deployScriptPath = join(importedDir, "scripts", "deploy.sh");
        writeFileSync(deployScriptPath, "#!/bin/sh\necho deploying\n", "utf8");
        chmodSync(deployScriptPath, 0o755);

        const vanishingDir = join(homeDir, ".agents", "skills", "vanishing-skill");
        mkdirSync(join(vanishingDir, "scripts"), { recursive: true });
        writeSkill(vanishingDir, "vanishing-skill", "Will be deleted");
        writeFileSync(join(vanishingDir, "scripts", "run.sh"), "#!/bin/sh\necho gone\n", "utf8");

        const service = yield* makeSkillsService({ baseDir, homeDir });
        const initial = yield* service.getSnapshot();
        const importedSkill = initial.skills.find((item) => item.name === "deploy-scripted");
        const vanishingSkill = initial.skills.find((item) => item.name === "vanishing-skill");
        expect(importedSkill?.source).toBe("agents");
        expect(vanishingSkill?.source).toBe("agents");

        yield* service.upsertSuggestion({
          id: "sug-stale-folder-disabled",
          threadId: "thread-stale",
          runId: "run-1",
          status: "pending",
          action: "update",
          skillName: "deploy-scripted",
          skillDescription: "Updated scripted deploy",
          reasoning: "Keep scripts even when folder disabled",
          content:
            "---\nname: deploy-scripted\ndescription: Updated scripted deploy\n---\n\nRun scripts/deploy.sh.\n",
          targetSkillId: importedSkill!.id,
          targetSkillPath: importedSkill!.path,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        });

        yield* service.upsertSuggestion({
          id: "sug-stale-deleted-dir",
          threadId: "thread-stale",
          runId: "run-2",
          status: "pending",
          action: "update",
          skillName: "vanishing-skill",
          skillDescription: "Updated vanishing skill",
          reasoning: "Source removed from disk",
          content:
            "---\nname: vanishing-skill\ndescription: Updated vanishing skill\n---\n\nRun scripts/run.sh.\n",
          targetSkillId: vanishingSkill!.id,
          targetSkillPath: vanishingSkill!.path,
          createdAt: "2026-01-01T00:01:00.000Z",
          updatedAt: "2026-01-01T00:01:00.000Z",
        });

        yield* service.updateConfig({ folders: { agents: false } });
        const afterDisable = yield* service.getSnapshot();
        expect(afterDisable.skills.find((s) => s.id === importedSkill!.id)).toBeUndefined();

        const accepted = yield* service.acceptSuggestion("sug-stale-folder-disabled");
        expect(accepted.suggestion.status).toBe("updated");
        const copiedScript = join(service.personalDir, "deploy-scripted", "scripts", "deploy.sh");
        expect(readFileSync(copiedScript, "utf8")).toBe("#!/bin/sh\necho deploying\n");
        if (process.platform !== "win32") {
          expect(statSync(copiedScript).mode & 0o111).not.toBe(0);
        }

        rmSync(vanishingDir, { recursive: true, force: true });
        const missingErr = yield* service
          .acceptSuggestion("sug-stale-deleted-dir")
          .pipe(Effect.flip);
        expect(missingErr.status).toBe(409);
        expect(missingErr.code).toBe("TARGET_SKILL_UNAVAILABLE");
        expect(existsSync(join(service.personalDir, "vanishing-skill"))).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }),
  );

  it.effect("keeps Copy-on-Write personal shadow disabled and out of active-skills when the target imported skill was disabled", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "xtwork-skills-disabled-cow-"));
      try {
        const baseDir = join(root, "base");
        const homeDir = join(root, "home");
        const importedDir = join(homeDir, ".agents", "skills", "release");
        writeSkill(importedDir, "release", "Release skill");

        const service = yield* makeSkillsService({ baseDir, homeDir });
        const initial = yield* service.getSnapshot();
        const releaseSkill = initial.skills.find((item) => item.name === "release");
        expect(releaseSkill?.source).toBe("agents");

        yield* service.setSkillEnabled(releaseSkill!.id, false);
        expect(readdirSync(service.activeSkillsDir)).toEqual([]);

        const updated = yield* service.autoSaveExtractedSkill({
          id: "sug-disabled-cow",
          threadId: "thread-disabled-cow",
          runId: "run-1",
          action: "update",
          skillName: "release",
          skillDescription: "Updated release skill",
          reasoning: "Keep disabled state across CoW",
          content: "---\nname: release\ndescription: Updated release skill\n---\n\nSteps.\n",
          targetSkillId: releaseSkill!.id,
          targetSkillPath: releaseSkill!.path,
        });

        const shadow = updated.snapshot.skills.find((item) => item.name === "release");
        expect(shadow?.id).toBe("personal:release");
        expect(shadow?.source).toBe("personal");
        expect(shadow?.enabled).toBe(false);
        expect(updated.snapshot.config.disabledSkillIds).toContain("personal:release");
        expect(readdirSync(service.activeSkillsDir)).toEqual([]);

        const reloaded = yield* makeSkillsService({ baseDir, homeDir });
        const reloadedSnap = yield* reloaded.getSnapshot();
        expect(reloadedSnap.skills.find((item) => item.id === "personal:release")?.enabled).toBe(
          false,
        );
        expect(readdirSync(reloaded.activeSkillsDir)).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }),
  );

  it.effect("handles CoW companion copying when baseDir resides inside an imported skill directory", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "xtwork-skills-self-nested-"));
      try {
        const homeDir = join(root, "home");
        const importedDir = join(homeDir, ".agents", "skills", "repo");
        const baseDir = join(importedDir, ".state");
        mkdirSync(join(importedDir, "scripts"), { recursive: true });
        writeSkill(importedDir, "repo", "Repo skill");
        writeFileSync(join(importedDir, "scripts", "check.sh"), "#!/bin/sh\necho check\n", "utf8");
        mkdirSync(baseDir, { recursive: true });
        writeFileSync(join(baseDir, "note.txt"), "state-sibling", "utf8");

        const service = yield* makeSkillsService({ baseDir, homeDir });
        const initial = yield* service.getSnapshot();
        const repoSkill = initial.skills.find((item) => item.name === "repo");
        expect(repoSkill?.source).toBe("agents");

        const saved = yield* service.autoSaveExtractedSkill({
          id: "sug-nested-base",
          threadId: "thread-nested",
          runId: "run-1",
          action: "update",
          skillName: "repo",
          skillDescription: "Updated repo skill",
          reasoning: "Nested baseDir safety",
          content: "---\nname: repo\ndescription: Updated repo skill\n---\n\nCheck.\n",
          targetSkillId: repoSkill!.id,
          targetSkillPath: repoSkill!.path,
        });

        expect(saved.suggestion.savedPath).toBe(join(baseDir, "skills", "repo", "SKILL.md"));
        expect(readFileSync(join(baseDir, "skills", "repo", "scripts", "check.sh"), "utf8")).toBe(
          "#!/bin/sh\necho check\n",
        );
        expect(readFileSync(join(baseDir, "skills", "repo", ".state", "note.txt"), "utf8")).toBe(
          "state-sibling",
        );
        expect(existsSync(join(baseDir, "skills", "repo", ".state", "skills", "repo"))).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }),
  );

  it.effect("copies companion references and scripts during Copy-on-Write while skipping .git, node_modules, and escaping symlinks", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "xtwork-skills-cow-assets-"));
      try {
        const baseDir = join(root, "base");
        const homeDir = join(root, "home");
        const outsideSecret = join(root, "outside-secret.txt");
        writeFileSync(outsideSecret, "TOP-SECRET", "utf8");

        const externalDir = join(homeDir, ".claude", "skills", "data-audit");
        mkdirSync(join(externalDir, "references"), { recursive: true });
        mkdirSync(join(externalDir, "scripts"), { recursive: true });
        mkdirSync(join(externalDir, ".git"), { recursive: true });
        mkdirSync(join(externalDir, "node_modules", "dep"), { recursive: true });
        writeFileSync(
          join(externalDir, "SKILL.md"),
          "---\nname: data-audit\ndescription: Audit dataset\n---\n\nOld instructions.\n",
          "utf8",
        );
        writeFileSync(
          join(externalDir, "references", "schemas.md"),
          "# Schemas\n\nuser_id: string\n",
          "utf8",
        );
        const helperPath = join(externalDir, "scripts", "helper.py");
        writeFileSync(helperPath, "#!/usr/bin/env python3\nprint('ok')\n", "utf8");
        chmodSync(helperPath, 0o755);
        writeFileSync(join(externalDir, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
        writeFileSync(join(externalDir, "node_modules", "dep", "index.js"), "module.exports = 1;\n", "utf8");
        symlinkSync(outsideSecret, join(externalDir, "references", "leak.txt"));

        const service = yield* makeSkillsService({ baseDir, homeDir });
        const initial = yield* service.getSnapshot();
        const extSkill = initial.skills.find((item) => item.name === "data-audit");
        expect(extSkill?.source).toBe("claude-code");

        const saved = yield* service.autoSaveExtractedSkill({
          id: "sug-assets-1",
          threadId: "thread-assets",
          runId: "run-1",
          action: "update",
          skillName: "data-audit",
          skillDescription: "Updated data audit",
          reasoning: "Added validation",
          content:
            "---\nname: data-audit\ndescription: Updated data audit\n---\n\nUse references/schemas.md and scripts/helper.py.\n",
          targetSkillId: extSkill!.id,
        });
        expect(saved.suggestion.status).toBe("updated");

        expect(
          readFileSync(
            join(service.activeSkillsDir, "data-audit", "references", "schemas.md"),
            "utf8",
          ),
        ).toBe("# Schemas\n\nuser_id: string\n");
        expect(
          readFileSync(
            join(service.activeSkillsDir, "data-audit", "scripts", "helper.py"),
            "utf8",
          ),
        ).toBe("#!/usr/bin/env python3\nprint('ok')\n");
        expect(existsSync(join(service.personalDir, "data-audit", ".git"))).toBe(false);
        expect(existsSync(join(service.personalDir, "data-audit", "node_modules"))).toBe(false);
        expect(
          existsSync(join(service.personalDir, "data-audit", "references", "leak.txt")),
        ).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }),
  );

  it.effect("preserves imported target skill name across repeated CoW updates even when author renames it", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "xtwork-skills-preserve-name-"));
      try {
        const baseDir = join(root, "base");
        const homeDir = join(root, "home");
        const importedDir = join(homeDir, ".agents", "skills", "my_tool");
        mkdirSync(importedDir, { recursive: true });
        writeFileSync(
          join(importedDir, "SKILL.md"),
          "---\nname: my_tool\ndescription: Original imported tool\n---\n\nOriginal.\n",
          "utf8",
        );

        const service = yield* makeSkillsService({ baseDir, homeDir }).pipe(
          Effect.provide(NodeServices.layer),
        );
        const initial = yield* service.getSnapshot();
        const imported = initial.skills.find((item) => item.name === "my_tool");
        expect(imported?.source).toBe("agents");

        const firstUpdate = yield* service.autoSaveExtractedSkill({
          id: "sug-rename-1",
          threadId: "thread-rename",
          runId: "run-1",
          action: "update",
          skillName: "my-tool",
          skillDescription: "Updated v1",
          reasoning: "Improved steps",
          content: "---\nname: my-tool\ndescription: Updated v1\n---\n\nV1.\n",
          targetSkillId: imported!.id,
          targetSkillPath: importedDir,
        });
        expect(firstUpdate.suggestion.skillName).toBe("my_tool");
        expect(firstUpdate.snapshot.skills.filter((item) => item.enabled).map((item) => item.name)).toEqual([
          "my_tool",
        ]);
        const personalShadow = firstUpdate.snapshot.skills.find((item) => item.name === "my_tool");
        expect(personalShadow?.source).toBe("personal");

        const secondUpdate = yield* service.autoSaveExtractedSkill({
          id: "sug-rename-2",
          threadId: "thread-rename",
          runId: "run-2",
          action: "update",
          skillName: "my-tool",
          skillDescription: "Updated v2",
          reasoning: "Improved again via live personal shadow ID",
          content: "---\nname: my-tool\ndescription: Updated v2\n---\n\nV2.\n",
          targetSkillId: personalShadow!.id,
        });
        expect(secondUpdate.suggestion.skillName).toBe("my_tool");
        expect(secondUpdate.suggestion.savedPath).toBe(firstUpdate.suggestion.savedPath);
        expect(secondUpdate.snapshot.skills.filter((item) => item.enabled).map((item) => item.name)).toEqual([
          "my_tool",
        ]);

        const thirdUpdate = yield* service.autoSaveExtractedSkill({
          id: "sug-rename-3",
          threadId: "thread-rename",
          runId: "run-3",
          action: "update",
          skillName: "my-tool",
          skillDescription: "Updated v3",
          reasoning: "Improved via original imported ID",
          content: "---\nname: my-tool\ndescription: Updated v3\n---\n\nV3.\n",
          targetSkillId: imported!.id,
          targetSkillPath: importedDir,
        });
        expect(thirdUpdate.suggestion.skillName).toBe("my_tool");
        expect(thirdUpdate.suggestion.savedPath).toBe(firstUpdate.suggestion.savedPath);
        expect(thirdUpdate.snapshot.skills.filter((item) => item.enabled).map((item) => item.name)).toEqual([
          "my_tool",
        ]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }),
  );

  it.effect("makes acceptSuggestion idempotent under repeated or concurrent accepts and keeps newer pending suggestions visible when older ones are dismissed", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "xtwork-skills-accept-order-"));
      try {
        const baseDir = join(root, "base");
        const homeDir = join(root, "home");
        mkdirSync(baseDir, { recursive: true });
        mkdirSync(homeDir, { recursive: true });

        const service = yield* makeSkillsService({ baseDir, homeDir }).pipe(
          Effect.provide(NodeServices.layer),
        );

        yield* service.upsertSuggestion({
          id: "sug-idem-1",
          threadId: "thread-idem",
          runId: "run-1",
          status: "pending",
          action: "create",
          skillName: "release",
          skillDescription: "Release checklist",
          reasoning: "Reusable",
          content: "---\nname: release\ndescription: Release checklist\n---\n\nSteps.\n",
          createdAt: "2026-12-10T10:00:00.000Z",
          updatedAt: "2026-12-10T10:00:00.000Z",
        });

        const [firstAccept, secondAccept] = yield* Effect.all(
          [service.acceptSuggestion("sug-idem-1"), service.acceptSuggestion("sug-idem-1")],
          { concurrency: "unbounded" },
        );
        expect(firstAccept.suggestion.status).toBe("created");
        expect(secondAccept.suggestion.status).toBe("created");
        expect(secondAccept.suggestion.savedPath).toBe(firstAccept.suggestion.savedPath);
        const snap = yield* service.getSnapshot();
        expect(snap.skills.filter((item) => item.source === "personal").map((item) => item.name)).toEqual([
          "release",
        ]);

        yield* service.upsertSuggestion({
          id: "sug-order-old",
          threadId: "thread-order",
          runId: "run-1",
          status: "pending",
          action: "create",
          skillName: "old-skill",
          skillDescription: "Old",
          reasoning: "Old",
          content: "---\nname: old-skill\ndescription: Old\n---\n\nOld.\n",
          createdAt: "2026-12-10T10:00:00.000Z",
          updatedAt: "2026-12-10T10:00:00.000Z",
        });
        yield* service.upsertSuggestion({
          id: "sug-order-new",
          threadId: "thread-order",
          runId: "run-2",
          status: "pending",
          action: "create",
          skillName: "new-skill",
          skillDescription: "New",
          reasoning: "New",
          content: "---\nname: new-skill\ndescription: New\n---\n\nNew.\n",
          createdAt: "2026-12-10T10:05:00.000Z",
          updatedAt: "2026-12-10T10:05:00.000Z",
        });

        yield* service.dismissSuggestion("sug-order-old");
        const latestAfterDismiss = yield* service.getLatestSuggestionForThread("thread-order");
        expect(latestAfterDismiss?.id).toBe("sug-order-new");
        expect(latestAfterDismiss?.status).toBe("pending");

        const reloaded = yield* makeSkillsService({ baseDir, homeDir }).pipe(
          Effect.provide(NodeServices.layer),
        );
        const latestAfterReload = yield* reloaded.getLatestSuggestionForThread("thread-order");
        expect(latestAfterReload?.id).toBe("sug-order-new");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }),
  );

  it.effect("does not write legacy disabled skill to disk when persisting config.json fails and detects live disk target edits with 409", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "xtwork-skills-p1-3-p1-5-"));
      try {
        const baseDir = join(root, "base");
        const homeDir = join(root, "home");
        const legacyDir = join(root, "legacy");
        mkdirSync(baseDir, { recursive: true });
        mkdirSync(homeDir, { recursive: true });
        mkdirSync(join(legacyDir, "agent-workspaces", "ws-1", "skills-inactive", "paused"), {
          recursive: true,
        });
        writeFileSync(
          join(legacyDir, "agent-workspaces", "ws-1", "skills-inactive", "paused", "SKILL.md"),
          "---\nname: paused\ndescription: Disabled in v1\n---\n\nPaused.\n",
        );

        const failingService = yield* makeSkillsService({
          baseDir,
          homeDir,
          writeSkillsConfig: async () => {
            throw new Error("disk full on config.json");
          },
        }).pipe(Effect.provide(NodeServices.layer));

        const legacyPreview = yield* failingService.previewImport({
          sourceKind: "legacy",
          legacySourceDir: legacyDir,
          conflictPolicy: "skip",
          preserveLegacyDisabledState: true,
        });
        const legacyReport = yield* failingService.executeImport({
          sourceKind: "legacy",
          legacySourceDir: legacyDir,
          conflictPolicy: "skip",
          preserveLegacyDisabledState: true,
          expectedPreviewFingerprint: legacyPreview.previewFingerprint,
        });
        expect(legacyReport.summary.failed).toBe(1);
        expect(legacyReport.summary.imported).toBe(0);
        expect(existsSync(join(baseDir, "skills", "paused"))).toBe(false);

        const restartedService = yield* makeSkillsService({ baseDir, homeDir }).pipe(
          Effect.provide(NodeServices.layer),
        );
        const restartedSnap = yield* restartedService.getSnapshot();
        const pausedAfterRestart = restartedSnap.skills.find((s) => s.name === "paused");
        expect(pausedAfterRestart).toBeUndefined();
        const activeEntries = existsSync(restartedService.activeSkillsDir)
          ? readdirSync(restartedService.activeSkillsDir)
          : [];
        expect(activeEntries.some((entry) => entry.includes("paused"))).toBe(false);

        const liveSkillDir = join(baseDir, "skills", "live-doc");
        writeSkill(liveSkillDir, "live-doc", "Initial V1", "Initial V1 body.\n");
        yield* restartedService.refresh("test");

        const srcDir = join(root, "src-live");
        writeSkill(srcDir, "live-doc", "Import version", "Imported body.\n");
        const overwritePreview = yield* restartedService.previewImport({
          sourceKind: "directory",
          directoryPath: srcDir,
          conflictPolicy: "overwrite",
        });

        writeSkill(liveSkillDir, "live-doc", "Edited V2 on disk", "Unsaved editor V2 body.\n");

        const driftError = yield* Effect.flip(
          restartedService.executeImport({
            sourceKind: "directory",
            directoryPath: srcDir,
            conflictPolicy: "overwrite",
            expectedPreviewFingerprint: overwritePreview.previewFingerprint,
          }),
        );
        expect(driftError.status).toBe(409);
        expect(driftError.code).toBe("PREVIEW_DRIFTED");
        expect(readFileSync(join(liveSkillDir, "SKILL.md"), "utf8")).toContain(
          "Unsaved editor V2 body.",
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }),
  );

  it.effect("keeps previously persisted disabledSkillIds intact when a second duplicate overwrite fails with EIO during staging rename", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "xtwork-skills-p1-3-dup-eio-"));
      try {
        const baseDir = join(root, "base");
        const homeDir = join(root, "home");
        const legacyDir = join(root, "legacy");
        mkdirSync(baseDir, { recursive: true });
        mkdirSync(homeDir, { recursive: true });

        const ws1Paused = join(legacyDir, "agent-workspaces", "ws-1", "skills-inactive", "paused");
        const ws2Paused = join(legacyDir, "agent-workspaces", "ws-2", "skills-inactive", "paused");
        writeSkill(ws1Paused, "paused", "Paused in ws-1", "Paused from workspace 1.\n");
        writeSkill(ws2Paused, "paused", "Paused in ws-2", "Paused from workspace 2.\n");

        let stagingRenameAttempts = 0;
        const service = yield* makeSkillsService({
          baseDir,
          homeDir,
          importRenameDir: async (oldPath, newPath) => {
            if (basename(oldPath).startsWith(".import-staging-")) {
              stagingRenameAttempts += 1;
              if (stagingRenameAttempts === 2) {
                throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" });
              }
            }
            await rename(oldPath, newPath);
          },
        }).pipe(Effect.provide(NodeServices.layer));

        const preview = yield* service.previewImport({
          sourceKind: "legacy",
          legacySourceDir: legacyDir,
          conflictPolicy: "overwrite",
          preserveLegacyDisabledState: true,
        });
        expect(preview.candidates).toHaveLength(2);
        expect(preview.candidates.every((c) => c.originalEnabled === false)).toBe(true);

        const report = yield* service.executeImport({
          sourceKind: "legacy",
          legacySourceDir: legacyDir,
          conflictPolicy: "overwrite",
          preserveLegacyDisabledState: true,
          expectedPreviewFingerprint: preview.previewFingerprint,
        });
        expect(stagingRenameAttempts).toBe(2);
        expect(report.summary.imported).toBe(1);
        expect(report.summary.failed).toBe(1);
        expect(report.summary.overwritten).toBe(0);
        expect(readFileSync(join(baseDir, "skills", "paused", "SKILL.md"), "utf8")).toContain(
          "Paused from workspace 1.",
        );

        const reloadedService = yield* makeSkillsService({ baseDir, homeDir }).pipe(
          Effect.provide(NodeServices.layer),
        );
        const reloadedSnap = yield* reloadedService.getSnapshot();
        const reloadedPaused = reloadedSnap.skills.find((s) => s.id === "personal:paused");
        expect(reloadedPaused).toBeDefined();
        expect(reloadedPaused?.enabled).toBe(false);
        expect(reloadedSnap.config.disabledSkillIds).toContain("personal:paused");
        const activeEntries = existsSync(reloadedService.activeSkillsDir)
          ? readdirSync(reloadedService.activeSkillsDir)
          : [];
        expect(activeEntries.some((entry) => entry.includes("paused"))).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }),
  );
});
