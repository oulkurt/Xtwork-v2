// @effect-diagnostics nodeBuiltinImport:off
import { createHash } from "node:crypto";
import {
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
import {
  DEFAULT_XTWORK_SKILLS_CONFIG,
  HIGH_ENABLED_SKILLS_WARNING_THRESHOLD,
} from "@t3tools/shared/xtworkSkills";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  ACTIVE_SKILLS_REVISION_FILENAME,
  MAX_STORED_SUGGESTIONS,
  SkillsCatalogError,
  allocateFreshPersonalSlug,
  deletePersonalSkill,
  readSkillDetail,
  readSkillsConfig,
  readSuggestionsStore,
  reconcileActiveSkillsDir,
  scanSkillsCatalog,
  writePersonalSkill,
  writeSkillsConfig,
  writeSuggestionsStore,
} from "./skillsCatalog.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeSkill(dir: string, name: string, description: string, body = "# Steps\n\nDo work.\n") {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}`,
    "utf8",
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("skillsCatalog", () => {
  it("scans all sources with precedence, depth limit 3, symlink aliases, broken symlinks, and claude plugins", async () => {
    const root = makeTempDir("xtwork-skills-cat-");
    const homeDir = join(root, "home");
    const personalDir = join(root, "base", "skills");
    const bundledDir = join(root, "bundled", "skills");

    writeSkill(join(personalDir, "shared-skill"), "shared-skill", "Personal wins");
    writeSkill(join(bundledDir, "shared-skill"), "shared-skill", "Bundled loses to personal");
    writeSkill(join(bundledDir, "bundled-only"), "bundled-only", "Bundled skill");

    writeSkill(join(homeDir, ".codebuddy", "skills", "wb-skill"), "wb-skill", "WorkBuddy primary");
    writeSkill(
      join(homeDir, ".workbuddy", "skills", "nested", "group", "deep-wb"),
      "deep-wb",
      "Depth 3 nested skill",
    );
    writeSkill(
      join(homeDir, ".workbuddy", "skills", "a", "b", "c", "too-deep"),
      "too-deep",
      "Depth 4 must be ignored",
    );
    writeSkill(join(homeDir, ".codebuddy", "skills", ".hidden-skill"), "hidden-skill", "Ignored hidden");
    writeSkill(join(homeDir, ".codebuddy", "skills", "node_modules", "nm-skill"), "nm-skill", "Ignored node_modules");

    writeSkill(join(homeDir, ".claude", "skills", "wb-skill"), "wb-skill", "Claude loses to WorkBuddy");
    writeSkill(join(homeDir, ".claude", "skills", "claude-only"), "claude-only", "Claude skill");

    const linkType = process.platform === "win32" ? "junction" : "dir";
    mkdirSync(join(homeDir, ".codex", "skills"), { recursive: true });
    symlinkSync(
      join(homeDir, ".claude", "skills", "claude-only"),
      join(homeDir, ".codex", "skills", "claude-alias"),
      linkType,
    );
    symlinkSync(
      join(root, "does-not-exist-target"),
      join(homeDir, ".codex", "skills", "broken-link"),
      linkType,
    );
    writeSkill(join(homeDir, ".codex", "skills", "codex-only"), "codex-only", "Codex skill");
    writeSkill(join(homeDir, ".agents", "skills", "agents-only"), "agents-only", "Agents skill");

    const pluginInstallDir = join(root, "plugin-cache", "demo-plugin");
    writeSkill(join(pluginInstallDir, "skills", "plugin-skill"), "plugin-skill", "From plugin");
    mkdirSync(join(homeDir, ".claude", "plugins"), { recursive: true });
    writeFileSync(
      join(homeDir, ".claude", "plugins", "installed_plugins.json"),
      JSON.stringify({
        version: 2,
        plugins: {
          "demo@marketplace": [{ installPath: pluginInstallDir }, { installPath: pluginInstallDir }],
        },
      }),
      "utf8",
    );

    const result = await scanSkillsCatalog({
      personalDir,
      bundledSkillsDir: bundledDir,
      homeDir,
      config: DEFAULT_XTWORK_SKILLS_CONFIG,
    });

    const byName = new Map(result.snapshot.skills.map((s) => [s.name, s]));
    expect(byName.get("shared-skill")?.source).toBe("personal");
    expect(byName.get("shared-skill")?.id).toBe("personal:shared-skill");
    expect(byName.get("shared-skill")?.editable).toBe(true);
    expect(byName.get("shared-skill")?.deletable).toBe(true);

    expect(byName.get("bundled-only")?.source).toBe("bundled");
    expect(byName.get("bundled-only")?.id).toBe("bundled:bundled-only");
    expect(byName.get("bundled-only")?.editable).toBe(false);
    expect(byName.get("bundled-only")?.deletable).toBe(false);

    expect(byName.get("wb-skill")?.source).toBe("workbuddy");
    expect(byName.get("deep-wb")?.source).toBe("workbuddy");
    expect(byName.has("too-deep")).toBe(false);
    expect(byName.has("hidden-skill")).toBe(false);
    expect(byName.has("nm-skill")).toBe(false);

    expect(byName.get("claude-only")?.source).toBe("claude-code");
    expect(byName.get("codex-only")?.source).toBe("codex");
    expect(byName.get("agents-only")?.source).toBe("agents");
    expect(byName.get("plugin-skill")?.source).toBe("claude-plugins");

    expect(result.snapshot.totalCount).toBe(8);
    expect(result.snapshot.enabledCount).toBe(8);
    expect(result.snapshot.countsBySource).toEqual({
      personal: 1,
      bundled: 1,
      workbuddy: 2,
      "claude-code": 1,
      codex: 1,
      agents: 1,
      "claude-plugins": 1,
    });

    for (const summary of result.snapshot.skills) {
      expect("content" in summary).toBe(false);
      expect("fullContent" in summary).toBe(false);
    }

    const detailEntry = result.entriesById.get("personal:shared-skill");
    expect(detailEntry).toBeDefined();
    const detail = await readSkillDetail(detailEntry!);
    expect(detail?.content).toBe("# Steps\n\nDo work.");
    expect(detail?.fullContent).toContain("description: Personal wins");
  });

  it("handles disabled external folders, disabledSkillIds, corrupt installed_plugins.json, and high-count warning", async () => {
    const root = makeTempDir("xtwork-skills-flags-");
    const homeDir = join(root, "home");
    const personalDir = join(root, "base", "skills");

    writeSkill(join(homeDir, ".claude", "skills", "claude-one"), "claude-one", "Claude skill");
    mkdirSync(join(homeDir, ".claude", "plugins"), { recursive: true });
    writeFileSync(join(homeDir, ".claude", "plugins", "installed_plugins.json"), "{corrupt json", "utf8");

    for (let index = 0; index < HIGH_ENABLED_SKILLS_WARNING_THRESHOLD + 2; index += 1) {
      const slug = `skill-${String(index).padStart(2, "0")}`;
      writeSkill(join(personalDir, slug), slug, `Skill ${index}`);
    }

    const result = await scanSkillsCatalog({
      personalDir,
      homeDir,
      config: {
        ...DEFAULT_XTWORK_SKILLS_CONFIG,
        folders: {
          ...DEFAULT_XTWORK_SKILLS_CONFIG.folders,
          claudeCode: false,
        },
        disabledSkillIds: ["personal:skill-00"],
      },
    });

    const claudeFolder = result.snapshot.folders.find((f) => f.key === "claudeCode");
    expect(claudeFolder?.exists).toBe(true);
    expect(claudeFolder?.enabled).toBe(false);
    expect(claudeFolder?.count).toBe(0);
    expect(result.snapshot.skills.some((s) => s.source === "claude-code")).toBe(false);
    expect(existsSync(join(homeDir, ".claude", "skills", "claude-one", "SKILL.md"))).toBe(true);

    const pluginsFolder = result.snapshot.folders.find((f) => f.key === "claudePlugins");
    expect(pluginsFolder?.exists).toBe(true);
    expect(pluginsFolder?.count).toBe(0);

    expect(result.snapshot.totalCount).toBe(HIGH_ENABLED_SKILLS_WARNING_THRESHOLD + 2);
    expect(result.snapshot.enabledCount).toBe(HIGH_ENABLED_SKILLS_WARNING_THRESHOLD + 1);
    expect(result.snapshot.warnings.length).toBe(1);
  });

  it("reconciles active-skills symlink farm idempotently and handles slug collisions", async () => {
    const root = makeTempDir("xtwork-skills-reconcile-");
    const activeDir = join(root, "active-skills");
    const dirA = join(root, "src-a", "my-tool");
    const dirB = join(root, "src-b", "my_tool");
    const dirC = join(root, "src-c", "other");
    writeSkill(dirA, "My-Tool", "First");
    writeSkill(dirB, "My_Tool", "Second colliding slug");
    writeSkill(dirC, "Other", "Third");

    const entryA = {
      dirPath: dirA,
      filePath: join(dirA, "SKILL.md"),
      summary: {
        id: "personal:my-tool",
        name: "My-Tool",
        description: "First",
        path: dirA,
        filePath: join(dirA, "SKILL.md"),
        source: "personal" as const,
        enabled: true,
        editable: true,
        deletable: true,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    };
    const entryB = {
      dirPath: dirB,
      filePath: join(dirB, "SKILL.md"),
      summary: {
        id: "workbuddy:1111222233334444",
        name: "My_Tool",
        description: "Second colliding slug",
        path: dirB,
        filePath: join(dirB, "SKILL.md"),
        source: "workbuddy" as const,
        enabled: true,
        editable: false,
        deletable: false,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    };
    const entryC = {
      dirPath: dirC,
      filePath: join(dirC, "SKILL.md"),
      summary: {
        id: "bundled:other",
        name: "Other",
        description: "Third",
        path: dirC,
        filePath: join(dirC, "SKILL.md"),
        source: "bundled" as const,
        enabled: true,
        editable: false,
        deletable: false,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    };

    const first = await reconcileActiveSkillsDir(activeDir, [entryA, entryB, entryC]);
    expect(first.activeCount).toBe(3);
    expect(first.added.length).toBe(3);
    expect(first.removed.length).toBe(0);
    expect(readdirSync(activeDir).length).toBe(3);

    const second = await reconcileActiveSkillsDir(activeDir, [entryA, entryB, entryC]);
    expect(second.added).toEqual([]);
    expect(second.removed).toEqual([]);
    expect(second.kept.length).toBe(3);

    const third = await reconcileActiveSkillsDir(activeDir, [entryA]);
    expect(third.activeCount).toBe(1);
    expect(third.kept).toEqual(["my-tool"]);
    expect(third.removed.length).toBe(2);
    expect(readdirSync(activeDir)).toEqual(["my-tool"]);
    expect(lstatSync(join(activeDir, "my-tool")).isSymbolicLink()).toBe(true);
  });

  it("writes, validates, rolls back, and deletes personal skills safely with path traversal guards", async () => {
    const root = makeTempDir("xtwork-skills-write-");
    const personalDir = join(root, "skills");
    const outsideDir = join(root, "outside");
    writeSkill(outsideDir, "outside", "Should never be deleted");

    await expect(
      writePersonalSkill({
        personalDir,
        slug: "../escape",
        content: "---\nname: bad\ndescription: bad\n---\n",
      }),
    ).rejects.toThrow(SkillsCatalogError);

    await expect(
      writePersonalSkill({
        personalDir,
        slug: "missing-frontmatter",
        content: "# No frontmatter",
      }),
    ).rejects.toThrow(SkillsCatalogError);

    const validContent = "---\nname: my-workflow\ndescription: Repeatable deploy check\n---\n\nRun checks.\n";
    const created = await writePersonalSkill({
      personalDir,
      slug: "my-workflow",
      content: validContent,
    });
    expect(created.id).toBe("personal:my-workflow");
    expect(readFileSync(created.filePath, "utf8")).toBe(validContent);

    await expect(
      writePersonalSkill({
        personalDir,
        slug: "my-workflow",
        content: "---\nname: my-workflow\ndescription: Updated\n---\n\nNew body.\n",
        verifyReadBack: async () => "corrupted-after-write",
      }),
    ).rejects.toThrow(SkillsCatalogError);
    expect(readFileSync(created.filePath, "utf8")).toBe(validContent);

    await expect(
      writePersonalSkill({
        personalDir,
        slug: "brand-new-bad",
        content: "---\nname: brand-new-bad\ndescription: Desc\n---\nBody\n",
        verifyReadBack: async () => "corrupted",
      }),
    ).rejects.toThrow(SkillsCatalogError);
    expect(existsSync(join(personalDir, "brand-new-bad"))).toBe(false);

    await expect(
      deletePersonalSkill({ personalDir, dirPath: outsideDir }),
    ).rejects.toThrow(SkillsCatalogError);
    expect(existsSync(join(outsideDir, "SKILL.md"))).toBe(true);

    await deletePersonalSkill({ personalDir, dirPath: created.dirPath });
    expect(existsSync(created.dirPath)).toBe(false);
  });

  it("persists config.json and suggestions.json atomically with cap and corruption recovery", async () => {
    const root = makeTempDir("xtwork-skills-store-");
    const configPath = join(root, "skills", "config.json");
    const suggestionsPath = join(root, "skills", "suggestions.json");

    expect(await readSkillsConfig(configPath)).toEqual(DEFAULT_XTWORK_SKILLS_CONFIG);
    await writeSkillsConfig(configPath, {
      ...DEFAULT_XTWORK_SKILLS_CONFIG,
      disabledSkillIds: ["bundled:pdf"],
    });
    const loadedConfig = await readSkillsConfig(configPath);
    expect(loadedConfig.disabledSkillIds).toEqual(["bundled:pdf"]);

    const manySuggestions = Array.from({ length: MAX_STORED_SUGGESTIONS + 25 }, (_, index) => ({
      id: `sug-${index}`,
      threadId: "thread-1",
      runId: `run-${index}`,
      status: "pending" as const,
      action: "create" as const,
      skillName: `skill-${index}`,
      skillDescription: "Desc",
      reasoning: "Reason",
      content: "---\nname: s\ndescription: d\n---\n",
      createdAt: `2026-01-01T00:00:${String(index % 60).padStart(2, "0")}.000Z`,
      updatedAt: `2026-01-01T${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}:00.000Z`,
    }));

    await writeSuggestionsStore(suggestionsPath, {
      version: 1,
      cursors: {
        "thread-1": {
          threadId: "thread-1",
          lastAnalyzedToolCallCount: 10,
          lastRunId: "run-1",
          updatedAt: "2026-01-01T01:00:00.000Z",
        },
      },
      suggestions: manySuggestions,
    });
    const loadedStore = await readSuggestionsStore(suggestionsPath);
    expect(loadedStore.suggestions.length).toBe(MAX_STORED_SUGGESTIONS);
    expect(loadedStore.cursors["thread-1"]?.lastAnalyzedToolCallCount).toBe(10);

    writeFileSync(suggestionsPath, "not-valid-json", "utf8");
    expect(await readSuggestionsStore(suggestionsPath)).toEqual({
      version: 1,
      cursors: {},
      suggestions: [],
    });
  });

  it("unlinks a symlinked active-skills root without deleting files inside its external target", async () => {
    const root = makeTempDir("xtwork-skills-symlink-root-");
    const externalDir = join(root, "external-user-data");
    mkdirSync(join(externalDir, "nested"), { recursive: true });
    writeFileSync(join(externalDir, "keep-me.txt"), "precious-data", "utf8");
    writeFileSync(join(externalDir, "nested", "notes.md"), "do-not-delete", "utf8");

    const piDir = join(root, "runtime", "pi");
    mkdirSync(piDir, { recursive: true });
    const activeDir = join(piDir, "active-skills");
    symlinkSync(externalDir, activeDir, process.platform === "win32" ? "junction" : "dir");

    const skillDir = join(root, "src", "safe-skill");
    writeSkill(skillDir, "safe-skill", "Safe skill");
    const entry = {
      dirPath: skillDir,
      filePath: join(skillDir, "SKILL.md"),
      summary: {
        id: "personal:safe-skill",
        name: "safe-skill",
        description: "Safe skill",
        path: skillDir,
        filePath: join(skillDir, "SKILL.md"),
        source: "personal" as const,
        enabled: true,
        editable: true,
        deletable: true,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    };

    const result = await reconcileActiveSkillsDir(activeDir, [entry]);
    expect(result.activeCount).toBe(1);
    const activeStats = lstatSync(activeDir);
    expect(activeStats.isDirectory()).toBe(true);
    expect(activeStats.isSymbolicLink()).toBe(false);
    expect(readdirSync(activeDir)).toEqual(["safe-skill"]);
    expect(readFileSync(join(externalDir, "keep-me.txt"), "utf8")).toBe("precious-data");
    expect(readFileSync(join(externalDir, "nested", "notes.md"), "utf8")).toBe("do-not-delete");

    const revFile = JSON.parse(
      readFileSync(join(piDir, ACTIVE_SKILLS_REVISION_FILENAME), "utf8"),
    ) as { revision: string };
    expect(revFile.revision).toBe(result.revision);
  });

  it("refuses deleting through an ancestor symlink inside personalDir while safely unlinking direct symlinks", async () => {
    const root = makeTempDir("xtwork-skills-ancestor-del-");
    const personalDir = join(root, "personal");
    const externalGroup = join(root, "external-group");
    const externalTarget = join(root, "external-target");
    mkdirSync(personalDir, { recursive: true });
    mkdirSync(externalGroup, { recursive: true });
    writeSkill(externalTarget, "alias-skill", "External target skill");

    const linkType = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(externalTarget, join(externalGroup, "alias-skill"), linkType);
    symlinkSync(externalGroup, join(personalDir, "group"), linkType);

    let caughtError: unknown = null;
    try {
      await deletePersonalSkill({
        personalDir,
        dirPath: join(personalDir, "group", "alias-skill"),
      });
    } catch (error) {
      caughtError = error;
    }
    expect(caughtError).toBeInstanceOf(SkillsCatalogError);
    expect((caughtError as SkillsCatalogError).code).toBe("FORBIDDEN_DELETE");
    expect(lstatSync(join(externalGroup, "alias-skill")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(externalTarget, "SKILL.md"))).toBe(true);

    symlinkSync(externalTarget, join(personalDir, "direct-alias"), linkType);
    await deletePersonalSkill({
      personalDir,
      dirPath: join(personalDir, "direct-alias"),
    });
    expect(existsSync(join(personalDir, "direct-alias"))).toBe(false);
    expect(existsSync(join(externalTarget, "SKILL.md"))).toBe(true);
  });

  it("preserves all 3 skills when 63/64-char names collide with a pre-occupied hash fallback name", async () => {
    const root = makeTempDir("xtwork-skills-collide-3-");
    const activeDir = join(root, "active-skills");
    const base63 = "a".repeat(63);
    const name1 = `${base63}1`;
    const name2 = `${base63}2`;
    const id2 = "workbuddy:collide-id-2";
    const hash2 = createHash("sha256").update(id2).digest("hex").slice(0, 8);
    const name3 = `${"a".repeat(54)}-${hash2}`;

    const dir1 = join(root, "s1");
    const dir2 = join(root, "s2");
    const dir3 = join(root, "s3");
    writeSkill(dir1, name1, "First 64-char colliding skill");
    writeSkill(dir2, name2, "Second 64-char colliding skill");
    writeSkill(dir3, name3, "Third skill occupying second skill first hash fallback");

    const makeEntry = (id: string, name: string, dirPath: string) => ({
      dirPath,
      filePath: join(dirPath, "SKILL.md"),
      summary: {
        id,
        name,
        description: `Desc ${name}`,
        path: dirPath,
        filePath: join(dirPath, "SKILL.md"),
        source: "personal" as const,
        enabled: true,
        editable: true,
        deletable: true,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    });

    const result = await reconcileActiveSkillsDir(activeDir, [
      makeEntry("personal:s1", name1, dir1),
      makeEntry("personal:s3", name3, dir3),
      makeEntry(id2, name2, dir2),
    ]);

    expect(result.activeCount).toBe(3);
    const links = readdirSync(activeDir);
    expect(links.length).toBe(3);
    const loadedNames = links
      .map((link) => readFileSync(join(activeDir, link, "SKILL.md"), "utf8"))
      .map((raw) => /name:\s*(.+)/.exec(raw)?.[1]?.trim())
      .sort();
    expect(loadedNames).toEqual([name1, name2, name3].sort());
  });

  it("loads skills with single-quoted and double-quoted YAML frontmatter keys into catalog and active-skills", async () => {
    const root = makeTempDir("xtwork-skills-quoted-keys-");
    const homeDir = join(root, "home");
    const personalDir = join(root, "base", "skills");
    const activeDir = join(root, "runtime", "pi", "active-skills");
    const quotedDir = join(personalDir, "quoted-yaml");
    mkdirSync(quotedDir, { recursive: true });
    writeFileSync(
      join(quotedDir, "SKILL.md"),
      '---\n"name": quoted-yaml\n\'description\': Quoted YAML key skill\n"allowed-tools":\n  - bash\n\'always-inject\': true\n---\n\nRun checks.\n',
      "utf8",
    );

    const scan = await scanSkillsCatalog({
      personalDir,
      homeDir,
      config: DEFAULT_XTWORK_SKILLS_CONFIG,
    });
    expect(scan.snapshot.totalCount).toBe(1);
    const summary = scan.snapshot.skills[0];
    expect(summary?.name).toBe("quoted-yaml");
    expect(summary?.description).toBe("Quoted YAML key skill");
    expect(summary?.allowedTools).toEqual(["bash"]);
    expect(summary?.alwaysInject).toBe(true);

    const entry = scan.entriesById.get(summary!.id)!;
    const reconciled = await reconcileActiveSkillsDir(activeDir, [entry]);
    expect(reconciled.activeCount).toBe(1);
    expect(readdirSync(activeDir)).toEqual(["quoted-yaml"]);
  });

  it("allocates a fresh unused personal directory even when an existing directory shares the same frontmatter name", async () => {
    const root = makeTempDir("xtwork-skills-fresh-slug-");
    const personalDir = join(root, "personal");
    writeSkill(join(personalDir, "my-tool"), "my-tool", "Existing personal skill");
    writeSkill(join(personalDir, "my-tool-2"), "my-tool", "Second existing personal skill");

    const allocated = await allocateFreshPersonalSlug(personalDir, "my-tool");
    expect(allocated).toBe("my-tool-3");
  });

  it("copies companion files without recursing when targetDir lives inside sourceDir", async () => {
    const root = makeTempDir("xtwork-skills-nested-dest-");
    const sourceDir = join(root, "imported-repo");
    const baseDir = join(sourceDir, ".state");
    const personalDir = join(baseDir, "skills");
    mkdirSync(join(sourceDir, "scripts"), { recursive: true });
    mkdirSync(baseDir, { recursive: true });
    writeSkill(sourceDir, "repo", "Source repo skill");
    writeFileSync(join(sourceDir, "scripts", "deploy.sh"), "#!/bin/sh\necho ok\n", "utf8");
    writeFileSync(join(baseDir, "sibling.txt"), "keep-sibling", "utf8");

    const written = await writePersonalSkill({
      personalDir,
      slug: "repo",
      content: "---\nname: repo\ndescription: Shadowed repo skill\n---\n\nUpdated body.\n",
      failIfExists: true,
      companionSourceDir: sourceDir,
    });

    expect(written.dirPath).toBe(join(personalDir, "repo"));
    expect(readFileSync(join(written.dirPath, "scripts", "deploy.sh"), "utf8")).toBe(
      "#!/bin/sh\necho ok\n",
    );
    expect(readFileSync(join(written.dirPath, ".state", "sibling.txt"), "utf8")).toBe(
      "keep-sibling",
    );
    expect(existsSync(join(written.dirPath, ".state", "skills", "repo"))).toBe(false);
  });

  it("reports skipped and shadowed diagnostics, supports case-insensitive skill.md, and isolates Win32 junction failures", async () => {
    const root = makeTempDir("xtwork-skills-diag-");
    const homeDir = join(root, "home");
    const personalDir = join(root, "base", "skills");
    const bundledDir = join(root, "bundled");
    const activeDir = join(root, "active-skills");

    mkdirSync(join(personalDir, "lower-case"), { recursive: true });
    writeFileSync(
      join(personalDir, "lower-case", "skill.md"),
      "---\nname: shared-name\ndescription: Personal wins\n---\n\nRun.\n",
    );
    mkdirSync(join(personalDir, "broken-fm"), { recursive: true });
    writeFileSync(join(personalDir, "broken-fm", "SKILL.md"), "No frontmatter at all\n");
    mkdirSync(join(personalDir, "bad-utf8"), { recursive: true });
    writeFileSync(join(personalDir, "bad-utf8", "SKILL.md"), Buffer.from([0xd6, 0xdc, 0xb1, 0xa8]));
    writeSkill(join(bundledDir, "dup"), "shared-name", "Shadowed bundled skill");
    writeSkill(join(personalDir, "healthy-two"), "healthy-two", "Healthy skill two");

    const scan = await scanSkillsCatalog({
      personalDir,
      bundledSkillsDir: bundledDir,
      homeDir,
      config: DEFAULT_XTWORK_SKILLS_CONFIG,
    });

    expect(scan.snapshot.totalCount).toBe(2);
    expect(scan.snapshot.diagnostics?.skipped.some((s) => s.code === "invalid_frontmatter")).toBe(
      true,
    );
    expect(scan.snapshot.diagnostics?.skipped.some((s) => s.code === "encoding_error")).toBe(true);
    expect(scan.snapshot.diagnostics?.shadowed).toHaveLength(1);
    expect(scan.snapshot.diagnostics?.shadowed[0]?.winnerSource).toBe("personal");
    expect(scan.snapshot.diagnostics?.shadowed[0]?.shadowedSource).toBe("bundled");

    const entries = [...scan.entriesById.values()];
    const linkedTargets: string[] = [];
    const reconciled = await reconcileActiveSkillsDir(activeDir, entries, {
      platform: "win32",
      symlinkFn: async (target, linkPath, type) => {
        expect(type).toBe("junction");
        if (target.includes("lower-case")) {
          const err = Object.assign(new Error("UNC junction unsupported"), { code: "EINVAL" });
          throw err;
        }
        linkedTargets.push(linkPath);
      },
    });

    expect(reconciled.activeCount).toBe(1);
    expect(reconciled.added).toHaveLength(1);
    expect(reconciled.failed).toHaveLength(1);
    expect(reconciled.failed[0]?.code).toBe("EINVAL");
    expect(reconciled.failed[0]?.reason).toContain("Windows 目录联接");
    expect(linkedTargets).toHaveLength(1);
  });
});
