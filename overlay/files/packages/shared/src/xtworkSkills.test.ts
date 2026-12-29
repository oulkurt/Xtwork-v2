import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_SKILL_EXTRACTION_MIN_TOOL_CALLS,
  DEFAULT_XTWORK_SKILLS_CONFIG,
  EXTERNAL_SKILL_FOLDER_KEYS,
  EXTERNAL_SKILL_FOLDER_SPECS,
  HIGH_ENABLED_SKILLS_WARNING_THRESHOLD,
  MAX_SKILL_EXTRACTION_TOOL_CALLS,
  MIN_SKILL_EXTRACTION_TOOL_CALLS,
  SKILL_SOURCE_IDS,
  SKILL_SOURCE_LABELS,
  SKILL_SOURCE_PRECEDENCE,
  isExternalSkillFolderKey,
  isSkillSourceId,
  isValidSkillSlug,
  normalizeSkillSlug,
  normalizeXtworkSkillsConfig,
  parseSkillFrontmatter,
  rewriteSkillFrontmatterName,
  shouldTriggerSkillExtraction,
} from "./xtworkSkills.ts";

describe("xtworkSkills constants and guards", () => {
  it("defines source precedence, labels, thresholds, and external folder specs", () => {
    expect(SKILL_SOURCE_IDS).toEqual([
      "personal",
      "bundled",
      "workbuddy",
      "claude-code",
      "codex",
      "agents",
      "claude-plugins",
    ]);
    expect(SKILL_SOURCE_PRECEDENCE).toEqual(SKILL_SOURCE_IDS);
    expect(EXTERNAL_SKILL_FOLDER_KEYS).toEqual([
      "workbuddy",
      "claudeCode",
      "codex",
      "agents",
      "claudePlugins",
    ]);

    expect(EXTERNAL_SKILL_FOLDER_SPECS).toEqual([
      {
        key: "workbuddy",
        source: "workbuddy",
        label: "WorkBuddy / CodeBuddy",
        displayPath: "~/.codebuddy/skills",
        relativePaths: [".codebuddy/skills", ".workbuddy/skills"],
      },
      {
        key: "claudeCode",
        source: "claude-code",
        label: "Claude Code 技能",
        displayPath: "~/.claude/skills",
        relativePaths: [".claude/skills"],
      },
      {
        key: "codex",
        source: "codex",
        label: "Codex CLI",
        displayPath: "~/.codex/skills",
        relativePaths: [".codex/skills"],
      },
      {
        key: "agents",
        source: "agents",
        label: "Agent Skills",
        displayPath: "~/.agents/skills",
        relativePaths: [".agents/skills"],
      },
      {
        key: "claudePlugins",
        source: "claude-plugins",
        label: "应用商店技能",
        displayPath: "~/.claude/plugins",
        relativePaths: [".claude/plugins"],
      },
    ]);

    expect(SKILL_SOURCE_LABELS).toEqual({
      personal: "个人技能",
      bundled: "内置技能",
      workbuddy: "WorkBuddy",
      "claude-code": "Claude Code 技能",
      codex: "Codex CLI",
      agents: "Agent Skills",
      "claude-plugins": "应用商店技能",
    });

    expect(DEFAULT_SKILL_EXTRACTION_MIN_TOOL_CALLS).toBe(5);
    expect(MIN_SKILL_EXTRACTION_TOOL_CALLS).toBe(1);
    expect(MAX_SKILL_EXTRACTION_TOOL_CALLS).toBe(30);
    expect(HIGH_ENABLED_SKILLS_WARNING_THRESHOLD).toBe(40);
    expect(DEFAULT_XTWORK_SKILLS_CONFIG).toEqual({
      version: 1,
      folders: {
        workbuddy: true,
        claudeCode: true,
        codex: true,
        agents: true,
        claudePlugins: true,
      },
      disabledSkillIds: ["bundled:guizang-ppt-skill"],
      extraction: {
        enabled: false,
        minToolCalls: 5,
        autoSave: false,
      },
    });
  });

  it("validates source IDs and external folder keys", () => {
    expect(isSkillSourceId("personal")).toBe(true);
    expect(isSkillSourceId("claude-plugins")).toBe(true);
    expect(isSkillSourceId("claudeCode")).toBe(false);
    expect(isSkillSourceId(null)).toBe(false);

    expect(isExternalSkillFolderKey("workbuddy")).toBe(true);
    expect(isExternalSkillFolderKey("claudeCode")).toBe(true);
    expect(isExternalSkillFolderKey("claude-code")).toBe(false);
    expect(isExternalSkillFolderKey("personal")).toBe(false);
  });
});

describe("normalizeXtworkSkillsConfig", () => {
  it("falls back to defaults on null, primitive, array, or empty objects", () => {
    expect(normalizeXtworkSkillsConfig(null)).toEqual(DEFAULT_XTWORK_SKILLS_CONFIG);
    expect(normalizeXtworkSkillsConfig(undefined)).toEqual(DEFAULT_XTWORK_SKILLS_CONFIG);
    expect(normalizeXtworkSkillsConfig("invalid")).toEqual(DEFAULT_XTWORK_SKILLS_CONFIG);
    expect(normalizeXtworkSkillsConfig([])).toEqual(DEFAULT_XTWORK_SKILLS_CONFIG);
    expect(normalizeXtworkSkillsConfig({})).toEqual(DEFAULT_XTWORK_SKILLS_CONFIG);
  });

  it("defaults disabledSkillIds to the guizang ppt skill only when omitted or undefined", () => {
    expect(normalizeXtworkSkillsConfig({}).disabledSkillIds).toEqual(["bundled:guizang-ppt-skill"]);
    expect(
      normalizeXtworkSkillsConfig({ disabledSkillIds: undefined }).disabledSkillIds,
    ).toEqual(["bundled:guizang-ppt-skill"]);
  });

  it("preserves an explicit empty disabledSkillIds array that re-enables the skill", () => {
    expect(normalizeXtworkSkillsConfig({ disabledSkillIds: [] }).disabledSkillIds).toEqual([]);
  });

  it("clamps minToolCalls, deduplicates disabledSkillIds, and defaults missing folder flags", () => {
    const normalized = normalizeXtworkSkillsConfig({
      version: 99,
      folders: {
        workbuddy: false,
        codex: "nope",
        claudePlugins: false,
        unknownKey: false,
      },
      disabledSkillIds: [
        " bundled:docx ",
        "",
        "personal:my-skill",
        "bundled:docx",
        42,
        "   ",
        "codex:review",
      ],
      extraction: {
        enabled: false,
        minToolCalls: 999,
        autoSave: true,
      },
    });

    expect(normalized).toEqual({
      version: 1,
      folders: {
        workbuddy: false,
        claudeCode: true,
        codex: true,
        agents: true,
        claudePlugins: false,
      },
      disabledSkillIds: ["bundled:docx", "personal:my-skill", "codex:review"],
      extraction: {
        enabled: false,
        minToolCalls: 30,
        autoSave: true,
      },
    });
  });

  it("handles lower bound, rounding, and non-finite minToolCalls values", () => {
    expect(normalizeXtworkSkillsConfig({ extraction: { minToolCalls: 0 } }).extraction.minToolCalls).toBe(1);
    expect(normalizeXtworkSkillsConfig({ extraction: { minToolCalls: -8 } }).extraction.minToolCalls).toBe(1);
    expect(normalizeXtworkSkillsConfig({ extraction: { minToolCalls: 7.6 } }).extraction.minToolCalls).toBe(8);
    expect(normalizeXtworkSkillsConfig({ extraction: { minToolCalls: Number.NaN } }).extraction.minToolCalls).toBe(5);
    expect(
      normalizeXtworkSkillsConfig({ extraction: { minToolCalls: Number.POSITIVE_INFINITY } }).extraction.minToolCalls,
    ).toBe(5);
    expect(normalizeXtworkSkillsConfig({ extraction: { minToolCalls: "10" } }).extraction.minToolCalls).toBe(5);
  });
});

describe("isValidSkillSlug and normalizeSkillSlug", () => {
  it("accepts valid slugs and rejects malformed, traversal, or double-hyphen slugs", () => {
    expect(isValidSkillSlug("a")).toBe(true);
    expect(isValidSkillSlug("9")).toBe(true);
    expect(isValidSkillSlug("my-skill-2")).toBe(true);
    expect(isValidSkillSlug("a".repeat(63))).toBe(true);

    expect(isValidSkillSlug("")).toBe(false);
    expect(isValidSkillSlug("a".repeat(64))).toBe(false);
    expect(isValidSkillSlug("-leading")).toBe(false);
    expect(isValidSkillSlug("trailing-")).toBe(false);
    expect(isValidSkillSlug("double--hyphen")).toBe(false);
    expect(isValidSkillSlug("UpperCase")).toBe(false);
    expect(isValidSkillSlug("under_score")).toBe(false);
    expect(isValidSkillSlug("has space")).toBe(false);
    expect(isValidSkillSlug(".")).toBe(false);
    expect(isValidSkillSlug("..")).toBe(false);
    expect(isValidSkillSlug("../escape")).toBe(false);
    expect(isValidSkillSlug("foo.bar")).toBe(false);
    expect(isValidSkillSlug("foo/bar")).toBe(false);
  });

  it("normalizes messy names into valid slugs and respects the 63-character boundary", () => {
    expect(normalizeSkillSlug("  My_Awesome Skill!!  ")).toBe("my-awesome-skill");
    expect(normalizeSkillSlug("Hello---World___2026")).toBe("hello-world-2026");
    expect(normalizeSkillSlug("../etc/passwd")).toBe("etcpasswd");
    expect(normalizeSkillSlug("---___   ---")).toBe("");
    expect(normalizeSkillSlug("纯中文名称")).toBe("");

    const boundaryInput = `${"a".repeat(62)} extra`;
    const boundarySlug = normalizeSkillSlug(boundaryInput);
    expect(boundarySlug).toBe("a".repeat(62));
    expect(isValidSkillSlug(boundarySlug)).toBe(true);

    const longSlug = normalizeSkillSlug("skill-".repeat(20));
    expect(longSlug.length).toBeLessThanOrEqual(63);
    expect(isValidSkillSlug(longSlug)).toBe(true);
  });
});

describe("parseSkillFrontmatter", () => {
  it("parses standard LF and CRLF frontmatter with BOM, optional fields, and body horizontal rules", () => {
    const markdown = [
      "\uFEFF---",
      "name: release-helper",
      "description: Automates release notes: drafts changelog and checks tags.",
      "license: MIT",
      "allowed-tools: Read, Grep, Bash(git status)",
      "always-inject: true",
      "---",
      "",
      "# Release Helper",
      "",
      "Step one.",
      "",
      "---",
      "",
      "Step two.",
      "",
    ].join("\r\n");

    const parsed = parseSkillFrontmatter(markdown);
    expect(parsed).toEqual({
      ok: true,
      name: "release-helper",
      description: "Automates release notes: drafts changelog and checks tags.",
      license: "MIT",
      allowedTools: ["Read", "Grep", "Bash(git status)"],
      alwaysInject: true,
      body: "# Release Helper\n\nStep one.\n\n---\n\nStep two.",
    });
  });

  it("handles double-quoted escapes, single-quoted escapes, and inline comments", () => {
    const markdown = [
      "---",
      'name: "xlsx-cleaner" # canonical slug',
      'description: "Handle \\"the xlsx\\" files in C:\\\\data\\nwith care"',
      "license: 'Proprietary ''internal'' terms' # note",
      "always-inject: FALSE # disabled explicitly",
      "---",
      "Body text",
    ].join("\n");

    const parsed = parseSkillFrontmatter(markdown);
    expect(parsed).toEqual({
      ok: true,
      name: "xlsx-cleaner",
      description: 'Handle "the xlsx" files in C:\\data\nwith care',
      license: "Proprietary 'internal' terms",
      alwaysInject: false,
      body: "Body text",
    });
  });

  it("handles folded (>) and literal (|) block scalars without double-unquoting", () => {
    const folded = [
      "---",
      "name: folded-skill",
      "description: >-",
      "  First line of summary",
      "  continues smoothly.",
      "",
      "  Second paragraph here.",
      "---",
      "",
      "Instructions",
    ].join("\n");

    expect(parseSkillFrontmatter(folded)).toEqual({
      ok: true,
      name: "folded-skill",
      description: "First line of summary continues smoothly.\nSecond paragraph here.",
      body: "Instructions",
    });

    const literal = [
      "---",
      "name: literal-skill",
      "description: |",
      '  "Keep quotes verbatim"',
      "  Line two stays on its own line",
      "---",
      "",
      "Details",
    ].join("\n");

    expect(parseSkillFrontmatter(literal)).toEqual({
      ok: true,
      name: "literal-skill",
      description: '"Keep quotes verbatim"\nLine two stays on its own line',
      body: "Details",
    });
  });

  it("parses YAML block lists, zero-indented lists, flow arrays, and quoted comma lists for allowed-tools", () => {
    const yamlList = [
      "---",
      "name: list-tools",
      "description: Uses YAML block list",
      "allowed-tools:",
      "  - Read",
      '  - "Bash(git, status)"',
      "  - Read",
      "  - Edit",
      "---",
      "Body",
    ].join("\n");

    expect(parseSkillFrontmatter(yamlList)).toEqual({
      ok: true,
      name: "list-tools",
      description: "Uses YAML block list",
      allowedTools: ["Read", "Bash(git, status)", "Edit"],
      body: "Body",
    });

    const zeroIndented = [
      "---",
      "name: flat-list",
      "description: Uses zero-indented list",
      "allowed-tools:",
      "- Glob",
      "- Grep",
      "---",
      "Body",
    ].join("\n");

    expect(parseSkillFrontmatter(zeroIndented)).toEqual({
      ok: true,
      name: "flat-list",
      description: "Uses zero-indented list",
      allowedTools: ["Glob", "Grep"],
      body: "Body",
    });

    const flowArray = [
      "---",
      "name: flow-list",
      "description: Uses flow array",
      'allowed-tools: [Read, "Write", \'Bash(npm test)\']',
      "---",
      "Body",
    ].join("\n");

    expect(parseSkillFrontmatter(flowArray)).toEqual({
      ok: true,
      name: "flow-list",
      description: "Uses flow array",
      allowedTools: ["Read", "Write", "Bash(npm test)"],
      body: "Body",
    });
  });

  it("ignores nested metadata blocks and omits absent optional fields", () => {
    const markdown = [
      "---",
      "name: outer-skill",
      "description: Top-level description",
      "metadata:",
      "  name: inner-should-not-override",
      "  author: team",
      "always-inject: maybe",
      "---",
      "# Content",
    ].join("\n");

    const parsed = parseSkillFrontmatter(markdown);
    expect(parsed).toEqual({
      ok: true,
      name: "outer-skill",
      description: "Top-level description",
      body: "# Content",
    });
  });

  it("returns structured errors for missing delimiters or required fields", () => {
    expect(parseSkillFrontmatter("# No frontmatter").ok).toBe(false);
    expect(parseSkillFrontmatter("---\nname: incomplete\ndescription: missing close").ok).toBe(false);
    expect(parseSkillFrontmatter("---\ndescription: only description\n---\nBody").ok).toBe(false);
    expect(parseSkillFrontmatter("---\nname: only-name\n---\nBody").ok).toBe(false);
    expect(parseSkillFrontmatter('---\nname: "   "\ndescription: ok\n---\nBody').ok).toBe(false);
    expect(parseSkillFrontmatter('---\nname: ok\ndescription: ""\n---\nBody').ok).toBe(false);
    expect(parseSkillFrontmatter('---\n"name\': bad\ndescription: ok\n---\nBody').ok).toBe(false);
  });

  it("parses single-quoted and double-quoted YAML frontmatter keys identically to unquoted keys", () => {
    const doubleQuoted = parseSkillFrontmatter(
      [
        "---",
        '"name": "quoted-double"',
        '"description": "Double quoted keys"',
        '"license": "MIT"',
        '"allowed-tools": [bash, read]',
        '"always-inject": true',
        "---",
        "",
        "Double quoted body.",
      ].join("\n"),
    );
    expect(doubleQuoted).toEqual({
      ok: true,
      name: "quoted-double",
      description: "Double quoted keys",
      license: "MIT",
      allowedTools: ["bash", "read"],
      alwaysInject: true,
      body: "Double quoted body.",
    });

    const singleQuoted = parseSkillFrontmatter(
      [
        "---",
        "'name': 'quoted-single'",
        "'description': 'Single quoted keys'",
        "'allowed-tools':",
        "  - grep",
        "  - edit",
        "'always-inject': false",
        "---",
        "",
        "Single quoted body.",
      ].join("\n"),
    );
    expect(singleQuoted).toEqual({
      ok: true,
      name: "quoted-single",
      description: "Single quoted keys",
      allowedTools: ["grep", "edit"],
      alwaysInject: false,
      body: "Single quoted body.",
    });
  });
});

describe("shouldTriggerSkillExtraction", () => {
  it("implements doubling cadence starting from minToolCalls", () => {
    expect(
      shouldTriggerSkillExtraction({
        enabled: false,
        minToolCalls: 5,
        totalToolCalls: 100,
        lastAnalyzedToolCallCount: 0,
      }),
    ).toBe(false);

    expect(
      shouldTriggerSkillExtraction({
        enabled: true,
        minToolCalls: 5,
        totalToolCalls: 4,
        lastAnalyzedToolCallCount: 0,
      }),
    ).toBe(false);
    expect(
      shouldTriggerSkillExtraction({
        enabled: true,
        minToolCalls: 5,
        totalToolCalls: 5,
        lastAnalyzedToolCallCount: 0,
      }),
    ).toBe(true);

    expect(
      shouldTriggerSkillExtraction({
        enabled: true,
        minToolCalls: 5,
        totalToolCalls: 9,
        lastAnalyzedToolCallCount: 5,
      }),
    ).toBe(false);
    expect(
      shouldTriggerSkillExtraction({
        enabled: true,
        minToolCalls: 5,
        totalToolCalls: 10,
        lastAnalyzedToolCallCount: 5,
      }),
    ).toBe(true);

    expect(
      shouldTriggerSkillExtraction({
        enabled: true,
        minToolCalls: 5,
        totalToolCalls: 19,
        lastAnalyzedToolCallCount: 10,
      }),
    ).toBe(false);
    expect(
      shouldTriggerSkillExtraction({
        enabled: true,
        minToolCalls: 5,
        totalToolCalls: 20,
        lastAnalyzedToolCallCount: 10,
      }),
    ).toBe(true);

    expect(
      shouldTriggerSkillExtraction({
        enabled: true,
        minToolCalls: 5,
        totalToolCalls: 39,
        lastAnalyzedToolCallCount: 20,
      }),
    ).toBe(false);
    expect(
      shouldTriggerSkillExtraction({
        enabled: true,
        minToolCalls: 5,
        totalToolCalls: 40,
        lastAnalyzedToolCallCount: 20,
      }),
    ).toBe(true);
  });

  it("handles small thresholds and boundary or non-finite inputs safely", () => {
    expect(
      shouldTriggerSkillExtraction({
        enabled: true,
        minToolCalls: 1,
        totalToolCalls: 1,
        lastAnalyzedToolCallCount: 0,
      }),
    ).toBe(true);
    expect(
      shouldTriggerSkillExtraction({
        enabled: true,
        minToolCalls: 1,
        totalToolCalls: 2,
        lastAnalyzedToolCallCount: 1,
      }),
    ).toBe(true);
    expect(
      shouldTriggerSkillExtraction({
        enabled: true,
        minToolCalls: 1,
        totalToolCalls: 3,
        lastAnalyzedToolCallCount: 2,
      }),
    ).toBe(false);
    expect(
      shouldTriggerSkillExtraction({
        enabled: true,
        minToolCalls: 1,
        totalToolCalls: 4,
        lastAnalyzedToolCallCount: 2,
      }),
    ).toBe(true);

    expect(
      shouldTriggerSkillExtraction({
        enabled: true,
        minToolCalls: 0,
        totalToolCalls: 0,
        lastAnalyzedToolCallCount: 0,
      }),
    ).toBe(false);
    expect(
      shouldTriggerSkillExtraction({
        enabled: true,
        minToolCalls: 5,
        totalToolCalls: 4,
        lastAnalyzedToolCallCount: 10,
      }),
    ).toBe(false);
    expect(
      shouldTriggerSkillExtraction({
        enabled: true,
        minToolCalls: Number.NaN,
        totalToolCalls: 10,
        lastAnalyzedToolCallCount: 0,
      }),
    ).toBe(false);
  });

  it("rewrites frontmatter name while preserving body, quoting, CRLF, and other fields", () => {
    const rewrittenSimple = rewriteSkillFrontmatterName(
      "---\r\n\"name\": my-tool\r\ndescription: Keep me\r\n---\r\n\r\nBody text.\r\n",
      "my_tool",
    );
    expect(rewrittenSimple).not.toBeNull();
    const parsedSimple = parseSkillFrontmatter(rewrittenSimple!);
    expect(parsedSimple).toEqual({
      ok: true,
      name: "my_tool",
      description: "Keep me",
      body: "Body text.",
    });

    const rewrittenBlock = rewriteSkillFrontmatterName(
      "---\nname: >-\n  multi line\n  name\ndescription: Block test\n---\n\nDone.\n",
      "clean-name",
    );
    expect(rewrittenBlock).not.toBeNull();
    expect(parseSkillFrontmatter(rewrittenBlock!)).toEqual({
      ok: true,
      name: "clean-name",
      description: "Block test",
      body: "Done.",
    });

    expect(rewriteSkillFrontmatterName("No frontmatter", "clean-name")).toBeNull();
  });
});
