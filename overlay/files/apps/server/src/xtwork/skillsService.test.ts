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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
          reasoning: "Reuse shadow slot",
          content:
            "---\nname: my_tool\ndescription: Second update\n---\n\nShadowed copy v2.\n",
          targetSkillId: externalSkill!.id,
        });
        expect(autoUpdated.suggestion.savedPath).toBe(join(personalDir, "my-tool-2", "SKILL.md"));
        expect(readFileSync(join(personalDir, "my-tool", "SKILL.md"), "utf8")).toBe(
          personalOriginal,
        );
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
});
