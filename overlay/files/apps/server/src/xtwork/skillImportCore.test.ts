// @effect-diagnostics nodeBuiltinImport:off
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vite-plus/test";
import type { SkillSummary } from "@t3tools/shared/xtworkSkills";
import {
  SkillImportError,
  assertSafeLocalSourcePath,
  decodeSkillMarkdownBuffer,
  executeSkillImport,
  extractArchiveToPrivateTempDir,
  previewSkillImport,
  scanImportDirectory,
  scanLegacySkillsFromSourceDir,
  validateZipEntryPath,
} from "./skillImportCore.ts";

interface ZipTestEntry {
  readonly name: string;
  readonly content?: Buffer | string;
  readonly compress?: boolean;
  readonly unixMode?: number;
  readonly spoofUncompressedSize?: number;
  readonly isDir?: boolean;
}

function buildTestZip(entries: readonly ZipTestEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const rawData =
      entry.content === undefined
        ? Buffer.alloc(0)
        : Buffer.isBuffer(entry.content)
          ? entry.content
          : Buffer.from(entry.content, "utf8");
    const method = entry.compress ? 8 : 0;
    const compData = method === 8 ? deflateRawSync(rawData) : rawData;
    const uncompSize = entry.spoofUncompressedSize ?? rawData.byteLength;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(compData.byteLength, 18);
    lfh.writeUInt32LE(uncompSize, 22);
    lfh.writeUInt16LE(nameBytes.byteLength, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBytes, compData);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(compData.byteLength, 20);
    cd.writeUInt32LE(uncompSize, 24);
    cd.writeUInt16LE(nameBytes.byteLength, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    const mode = entry.unixMode ?? (entry.isDir ? 0o040755 : 0o100644);
    cd.writeUInt32LE((mode << 16) >>> 0, 38);
    cd.writeUInt32LE(offset, 42);

    centralParts.push(cd, nameBytes);
    offset += lfh.byteLength + nameBytes.byteLength + compData.byteLength;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function makeExistingSkill(
  slug: string,
  name: string,
  source: SkillSummary["source"] = "personal",
): SkillSummary {
  return {
    id: `${source}:${slug}`,
    name,
    description: "existing",
    path: `/personal/${slug}`,
    filePath: `/personal/${slug}/SKILL.md`,
    source,
    enabled: true,
    editable: source === "personal",
    deletable: source === "personal",
    updatedAt: "2026-12-30T00:00:00.000Z",
  };
}

describe("skillImportCore discovery, encoding, legacy sync, and conflict policies", () => {
  it("discovers skills from depth=0 up to depth=5, skips ignored dirs, and normalizes skill.md case", async () => {
    const root = mkdtempSync(join(tmpdir(), "xtwork-import-depth-"));
    try {
      const singleSkillRoot = join(root, "single");
      mkdirSync(singleSkillRoot, { recursive: true });
      writeFileSync(
        join(singleSkillRoot, "skill.md"),
        "---\nname: root-skill\ndescription: At depth 0\n---\n\nBody.\n",
      );
      const foundRoot = await scanImportDirectory(singleSkillRoot);
      expect(foundRoot).toHaveLength(1);
      expect(foundRoot[0]?.manifestFilename).toBe("skill.md");

      const parentRoot = join(root, "parent");
      const deep5 = join(parentRoot, "l1", "l2", "l3", "l4", "l5");
      const deep6 = join(parentRoot, "a1", "a2", "a3", "a4", "a5", "a6");
      const ignoredGit = join(parentRoot, ".git", "hidden-skill");
      const ignoredNodeModules = join(parentRoot, "node_modules", "pkg-skill");
      const ignoredMacosx = join(parentRoot, "__MACOSX", "mac-skill");
      for (const dir of [deep5, deep6, ignoredGit, ignoredNodeModules, ignoredMacosx]) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "SKILL.md"), "---\nname: test\ndescription: desc\n---\n");
      }

      const foundParent = await scanImportDirectory(parentRoot);
      expect(foundParent).toHaveLength(1);
      expect(foundParent[0]?.dirPath.endsWith(join("l1", "l2", "l3", "l4", "l5"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("extracts multi-skill .zip and .skill archives, unwraps wrapper folder, and cleans temp dir", async () => {
    const root = mkdtempSync(join(tmpdir(), "xtwork-import-zip-"));
    try {
      const personalDir = join(root, "personal");
      const archiveBytes = buildTestZip([
        {
          name: "bundle-main/alpha/SKILL.md",
          content: "---\nname: alpha-skill\ndescription: Alpha helper\n---\n\nRun alpha.\n",
          compress: true,
        },
        {
          name: "bundle-main/alpha/scripts/run.sh",
          content: "#!/bin/sh\necho never-run\n",
          compress: true,
        },
        {
          name: "bundle-main/beta/Skill.md",
          content: "# 周报整理\n\n从提交日志自动生成每周研发摘要。\n",
          compress: true,
        },
        {
          name: "__MACOSX/bundle-main/alpha/._SKILL.md",
          content: "junk",
        },
      ]);

      const preview = await previewSkillImport(
        {
          sourceKind: "archive",
          archives: [{ name: "team-pack.skill", bytes: archiveBytes }],
          conflictPolicy: "skip",
        },
        [],
        { personalDir },
      );

      expect(preview.candidates).toHaveLength(2);
      const alpha = preview.candidates.find((c) => c.name === "alpha-skill");
      const beta = preview.candidates.find((c) => c.name === "周报整理");
      expect(alpha?.companionFileCount).toBe(1);
      expect(alpha?.status).toBe("ready");
      expect(beta?.status).toBe("needs_repair");
      expect(beta?.targetSlug).toMatch(/^skill-[0-9a-f]{8}$/);
      expect(beta?.warnings.some((w) => w.includes("SKILL.md"))).toBe(true);

      const execution = await executeSkillImport(
        {
          sourceKind: "archive",
          archives: [{ name: "team-pack.skill", bytes: archiveBytes }],
          conflictPolicy: "skip",
          expectedPreviewFingerprint: preview.previewFingerprint,
        },
        { personalDir, existingSkills: [] },
      );

      expect(execution.report.summary.imported).toBe(2);
      expect(execution.report.summary.failed).toBe(0);
      expect(existsSync(join(personalDir, "alpha-skill", "SKILL.md"))).toBe(true);
      expect(existsSync(join(personalDir, "alpha-skill", "scripts", "run.sh"))).toBe(true);
      expect(existsSync(join(personalDir, beta!.targetSlug, "SKILL.md"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("decodes UTF-16LE, UTF-16BE, and GBK/GB18030 without modifying source files", () => {
    const utf16LeBody = Buffer.from("---\nname: le\ndescription: UTF16LE\n---\n\n你好\n", "utf16le");
    const utf16Le = Buffer.concat([Buffer.from([0xff, 0xfe]), utf16LeBody]);
    const resLe = decodeSkillMarkdownBuffer(utf16Le);
    expect(resLe.ok).toBe(true);
    if (resLe.ok) {
      expect(resLe.encoding).toBe("utf-16le");
      expect(resLe.text).toContain("你好");
      expect(resLe.warnings[0]).toContain("UTF-16LE");
    }

    const gbkBytes = Buffer.from([
      0x2d, 0x2d, 0x2d, 0x0a,
      0x6e, 0x61, 0x6d, 0x65, 0x3a, 0x20, 0xd6, 0xdc, 0xb1, 0xa8, 0x0a,
      0x64, 0x65, 0x73, 0x63, 0x72, 0x69, 0x70, 0x74, 0x69, 0x6f, 0x6e, 0x3a, 0x20, 0xd6, 0xdc, 0xb1, 0xa8, 0x0a,
      0x2d, 0x2d, 0x2d, 0x0a,
    ]);
    const resGbk = decodeSkillMarkdownBuffer(gbkBytes);
    expect(resGbk.ok).toBe(true);
    if (resGbk.ok) {
      expect(resGbk.encoding).toBe("gb18030");
      expect(resGbk.text).toContain("周报");
      expect(resGbk.warnings[0]).toContain("GBK");
    }
  });

  it("scans legacy v1 skills, preserves skills-inactive disabled state, skips bundled defaults by default, and reads .source.json", async () => {
    const root = mkdtempSync(join(tmpdir(), "xtwork-legacy-skills-"));
    try {
      const legacyDir = join(root, ".xiaotong-work");
      const personalDir = join(root, "personal");
      mkdirSync(join(legacyDir, "agent-workspaces", "proj-a", "skills", "active-one"), {
        recursive: true,
      });
      mkdirSync(join(legacyDir, "agent-workspaces", "proj-a", "skills-inactive", "paused-one"), {
        recursive: true,
      });
      mkdirSync(join(legacyDir, "default-skills", "pdf"), { recursive: true });
      mkdirSync(join(legacyDir, "default-skills", "proma-coach"), { recursive: true });

      writeFileSync(
        join(legacyDir, "agent-workspaces.json"),
        JSON.stringify([{ id: "w1", slug: "proj-a", name: "产品研发组" }]),
      );
      const gbkSkill = Buffer.from([
        0x23, 0x20, 0xd6, 0xdc, 0xb1, 0xa8, 0x0a, 0x0a, 0xd6, 0xdc, 0xb1, 0xa8, 0xd5, 0xfd, 0xce, 0xc4, 0x0a,
      ]);
      const activeSkillMd = join(
        legacyDir,
        "agent-workspaces",
        "proj-a",
        "skills",
        "active-one",
        "SKILL.md",
      );
      writeFileSync(activeSkillMd, gbkSkill);
      writeFileSync(
        join(legacyDir, "agent-workspaces", "proj-a", "skills", "active-one", ".source.json"),
        JSON.stringify({
          sourceWorkspaceSlug: "origin-ws",
          sourceWorkspaceName: "上游工作区",
          importedAt: "2026-10-01T00:00:00.000Z",
          sourceVersion: "1.0.0",
        }),
      );
      writeFileSync(
        join(legacyDir, "agent-workspaces", "proj-a", "skills-inactive", "paused-one", "SKILL.md"),
        "---\nname: paused-one\ndescription: Disabled in v1\n---\n\nPaused.\n",
      );
      writeFileSync(
        join(legacyDir, "default-skills", "pdf", "SKILL.md"),
        "---\nname: pdf\ndescription: Old pdf\n---\n",
      );
      writeFileSync(
        join(legacyDir, "default-skills", "proma-coach", "SKILL.md"),
        "---\nname: proma-coach\ndescription: Old coach\n---\n",
      );

      const discovered = await scanLegacySkillsFromSourceDir(legacyDir);
      expect(discovered).toHaveLength(4);

      const existingBundled = [
        makeExistingSkill("pdf", "pdf", "bundled"),
        makeExistingSkill("xiaotong-coach", "xiaotong-coach", "bundled"),
      ];

      const preview = await previewSkillImport(
        {
          sourceKind: "legacy",
          legacySourceDir: legacyDir,
          conflictPolicy: "skip",
          preserveLegacyDisabledState: true,
        },
        existingBundled,
        { personalDir },
      );

      const activeCandidate = preview.candidates.find((c) => c.originKind === "legacy-active");
      const inactiveCandidate = preview.candidates.find((c) => c.originKind === "legacy-inactive");
      const pdfDefault = preview.candidates.find((c) => c.name === "pdf");
      const coachDefault = preview.candidates.find((c) => c.name === "proma-coach");

      expect(activeCandidate?.workspaceName).toBe("产品研发组");
      expect(activeCandidate?.encoding).toBe("gb18030");
      expect(activeCandidate?.sourceMeta?.sourceWorkspaceName).toBe("上游工作区");
      expect(activeCandidate?.defaultSelected).toBe(true);
      expect(inactiveCandidate?.originalEnabled).toBe(false);
      expect(inactiveCandidate?.defaultSelected).toBe(true);
      expect(pdfDefault?.defaultSelected).toBe(false);
      expect(coachDefault?.defaultSelected).toBe(false);

      const execution = await executeSkillImport(
        {
          sourceKind: "legacy",
          legacySourceDir: legacyDir,
          conflictPolicy: "skip",
          preserveLegacyDisabledState: true,
          expectedPreviewFingerprint: preview.previewFingerprint,
        },
        { personalDir, existingSkills: existingBundled },
      );

      expect(execution.report.summary.imported).toBe(2);
      expect(execution.newlyDisabledSkillIds).toEqual(["personal:paused-one"]);
      expect(readFileSync(activeSkillMd)).toEqual(gbkSkill);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("handles skip, overwrite, rename conflict policies, isolates per-item failures, and detects 409 preview drift", async () => {
    const root = mkdtempSync(join(tmpdir(), "xtwork-conflict-"));
    try {
      const srcDir = join(root, "src");
      const personalDir = join(root, "personal");
      mkdirSync(join(personalDir, "shared-tool"), { recursive: true });
      writeFileSync(
        join(personalDir, "shared-tool", "SKILL.md"),
        "---\nname: shared-tool\ndescription: Old personal\n---\n\nOld body.\n",
      );

      mkdirSync(join(srcDir, "shared-tool"), { recursive: true });
      writeFileSync(
        join(srcDir, "shared-tool", "SKILL.md"),
        "---\nname: shared-tool\ndescription: New version\n---\n\nNew body.\n",
      );
      mkdirSync(join(srcDir, "good-new"), { recursive: true });
      writeFileSync(
        join(srcDir, "good-new", "SKILL.md"),
        "---\nname: good-new\ndescription: Healthy skill\n---\n\nRun.\n",
      );
      mkdirSync(join(srcDir, "bad-empty"), { recursive: true });
      writeFileSync(join(srcDir, "bad-empty", "SKILL.md"), "   \n");

      const existing = [makeExistingSkill("shared-tool", "shared-tool", "personal")];

      const previewSkip = await previewSkillImport(
        { sourceKind: "directory", directoryPath: srcDir, conflictPolicy: "skip" },
        existing,
        { personalDir },
      );
      const execSkip = await executeSkillImport(
        {
          sourceKind: "directory",
          directoryPath: srcDir,
          conflictPolicy: "skip",
          expectedPreviewFingerprint: previewSkip.previewFingerprint,
          selectedCandidateIds: previewSkip.candidates.map((c) => c.candidateId),
        },
        { personalDir, existingSkills: existing },
      );
      expect(execSkip.report.summary.imported).toBe(1);
      expect(execSkip.report.summary.skipped).toBe(1);
      expect(execSkip.report.summary.failed).toBe(1);
      expect(readFileSync(join(personalDir, "shared-tool", "SKILL.md"), "utf8")).toContain("Old body.");

      const previewRename = await previewSkillImport(
        { sourceKind: "directory", directoryPath: srcDir, conflictPolicy: "rename" },
        existing,
        { personalDir },
      );
      const sharedCandidate = previewRename.candidates.find((c) => c.name === "shared-tool")!;
      const execRename = await executeSkillImport(
        {
          sourceKind: "directory",
          directoryPath: srcDir,
          conflictPolicy: "rename",
          expectedPreviewFingerprint: previewRename.previewFingerprint,
          selectedCandidateIds: [sharedCandidate.candidateId],
        },
        { personalDir, existingSkills: existing },
      );
      expect(execRename.report.summary.renamed).toBe(1);
      expect(existsSync(join(personalDir, "shared-tool-2", "SKILL.md"))).toBe(true);

      const previewOverwrite = await previewSkillImport(
        { sourceKind: "directory", directoryPath: srcDir, conflictPolicy: "overwrite" },
        existing,
        { personalDir },
      );
      writeFileSync(
        join(srcDir, "shared-tool", "SKILL.md"),
        "---\nname: shared-tool\ndescription: Drifted\n---\n\nChanged after preview.\n",
      );
      await expect(
        executeSkillImport(
          {
            sourceKind: "directory",
            directoryPath: srcDir,
            conflictPolicy: "overwrite",
            expectedPreviewFingerprint: previewOverwrite.previewFingerprint,
          },
          { personalDir, existingSkills: existing },
        ),
      ).rejects.toMatchObject({ code: "PREVIEW_DRIFTED", status: 409 });

      const refreshedOverwrite = await previewSkillImport(
        { sourceKind: "directory", directoryPath: srcDir, conflictPolicy: "overwrite" },
        existing,
        { personalDir },
      );
      const targetOverwrite = refreshedOverwrite.candidates.find((c) => c.name === "shared-tool")!;
      const execOverwrite = await executeSkillImport(
        {
          sourceKind: "directory",
          directoryPath: srcDir,
          conflictPolicy: "overwrite",
          expectedPreviewFingerprint: refreshedOverwrite.previewFingerprint,
          selectedCandidateIds: [targetOverwrite.candidateId],
        },
        { personalDir, existingSkills: existing },
      );
      expect(execOverwrite.report.summary.overwritten).toBe(1);
      expect(readFileSync(join(personalDir, "shared-tool", "SKILL.md"), "utf8")).toContain(
        "Changed after preview.",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("skillImportCore security negative guardrails", () => {
  it("blocks UNC paths, Windows device paths, NTFS ADS, traversal, null bytes, and Windows reserved names", async () => {
    const unsafePaths = [
      "\\\\server\\share\\skills",
      "//server/share/skills",
      "\\\\?\\C:\\skills",
      "\\\\.\\pipe\\evil",
      "C:\\skills\\evil:stream",
      "/tmp/skills/../../etc",
      "/tmp/skills/\0bad",
      "/tmp/CON/skill",
      "/tmp/NUL",
      "/tmp/COM1/skill",
      "/tmp/LPT9",
      "/tmp/trailing./skill",
      "/tmp/trailing /skill",
      "relative/path",
    ];
    for (const unsafe of unsafePaths) {
      await expect(assertSafeLocalSourcePath(unsafe, "directory")).rejects.toBeInstanceOf(
        SkillImportError,
      );
    }
  });

  it("blocks symlink source roots and skips escaping companion symlinks without leaking outside files", async () => {
    const root = mkdtempSync(join(tmpdir(), "xtwork-symlink-guard-"));
    try {
      const secretFile = join(root, "secret.txt");
      writeFileSync(secretFile, "TOP_SECRET_DATA");

      const realSrc = join(root, "real-src");
      mkdirSync(realSrc, { recursive: true });
      writeFileSync(
        join(realSrc, "SKILL.md"),
        "---\nname: safe-skill\ndescription: With escaping link\n---\n\nRun.\n",
      );
      symlinkSync(secretFile, join(realSrc, "leak.txt"));

      const linkRoot = join(root, "link-src");
      symlinkSync(realSrc, linkRoot, "dir");

      await expect(assertSafeLocalSourcePath(linkRoot, "directory")).rejects.toMatchObject({
        code: "SYMLINK_BLOCKED",
      });

      const personalDir = join(root, "personal");
      const preview = await previewSkillImport(
        { sourceKind: "directory", directoryPath: realSrc },
        [],
        { personalDir },
      );
      expect(preview.candidates[0]?.warnings.some((w) => w.includes("符号链接"))).toBe(true);
      const exec = await executeSkillImport(
        {
          sourceKind: "directory",
          directoryPath: realSrc,
          expectedPreviewFingerprint: preview.previewFingerprint,
        },
        { personalDir, existingSkills: [] },
      );
      expect(exec.report.summary.imported).toBe(1);
      expect(existsSync(join(personalDir, "safe-skill", "leak.txt"))).toBe(false);

      const personalSymlinkTarget = join(root, "outside-target");
      mkdirSync(personalSymlinkTarget, { recursive: true });
      const personalSymlinkDir = join(personalDir, "hijacked");
      symlinkSync(personalSymlinkTarget, personalSymlinkDir, "dir");
      expect(lstatSync(personalSymlinkDir).isSymbolicLink()).toBe(true);

      const hijackedSrc = join(root, "hijacked-src");
      mkdirSync(hijackedSrc, { recursive: true });
      writeFileSync(
        join(hijackedSrc, "SKILL.md"),
        "---\nname: hijacked\ndescription: Attempt overwrite symlink\n---\n",
      );
      const hijackPreview = await previewSkillImport(
        { sourceKind: "directory", directoryPath: hijackedSrc, conflictPolicy: "overwrite" },
        [makeExistingSkill("hijacked", "hijacked", "personal")],
        { personalDir },
      );
      expect(hijackPreview.candidates[0]?.status).toBe("invalid");
      expect(hijackPreview.candidates[0]?.defaultSelected).toBe(false);
      const hijackExec = await executeSkillImport(
        {
          sourceKind: "directory",
          directoryPath: hijackedSrc,
          conflictPolicy: "overwrite",
          expectedPreviewFingerprint: hijackPreview.previewFingerprint,
          selectedCandidateIds: [hijackPreview.candidates[0]!.candidateId],
        },
        { personalDir, existingSkills: [makeExistingSkill("hijacked", "hijacked", "personal")] },
      );
      expect(hijackExec.report.summary.failed).toBe(1);
      expect(existsSync(join(personalSymlinkTarget, "SKILL.md"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("blocks zip-slip, zip symlinks, zip entry count bombs, and zip expansion ratio bombs", async () => {
    for (const dangerous of [
      "../../evil.txt",
      "/etc/passwd",
      "C:\\Windows\\evil.txt",
      "\\\\server\\share\\x",
      "skill/bad:ads.txt",
      "skill/CON/SKILL.md",
      "skill/foo\0bar",
    ]) {
      expect(() => validateZipEntryPath(dangerous)).toThrow(SkillImportError);
    }

    const slipZip = buildTestZip([{ name: "../../escape/SKILL.md", content: "bad" }]);
    await expect(extractArchiveToPrivateTempDir("slip.zip", slipZip)).rejects.toMatchObject({
      code: "ZIP_SLIP_BLOCKED",
    });

    const symlinkZip = buildTestZip([
      { name: "my-skill/link", content: "/etc/passwd", unixMode: 0o120777 },
    ]);
    await expect(extractArchiveToPrivateTempDir("link.zip", symlinkZip)).rejects.toMatchObject({
      code: "ZIP_SYMLINK_BLOCKED",
    });

    const tooManyEntries = Array.from({ length: 2001 }, (_, i) => ({
      name: `f/file-${i}.txt`,
      content: "a",
    }));
    const countBombZip = buildTestZip(tooManyEntries);
    await expect(extractArchiveToPrivateTempDir("many.zip", countBombZip)).rejects.toMatchObject({
      code: "ZIP_BOMB_LIMIT",
    });

    const highRatioPayload = Buffer.alloc(200 * 1024, 0x41);
    const ratioBombZip = buildTestZip([
      { name: "bomb/SKILL.md", content: highRatioPayload, compress: true },
    ]);
    await expect(extractArchiveToPrivateTempDir("bomb.zip", ratioBombZip)).rejects.toMatchObject({
      code: "ZIP_BOMB_LIMIT",
    });
  });

  it("binds nested overwrite targets accurately, preserves unrelated grouped skills, and rejects ambiguous or group-parent overwrites", async () => {
    const root = mkdtempSync(join(tmpdir(), "xtwork-p1-1-"));
    try {
      const personalDir = join(root, "personal");
      mkdirSync(join(personalDir, "group", "weekly"), { recursive: true });
      writeFileSync(
        join(personalDir, "group", "weekly", "SKILL.md"),
        "---\nname: weekly\ndescription: Old grouped weekly\n---\n\nOld grouped body.\n",
      );
      mkdirSync(join(personalDir, "weekly", "other"), { recursive: true });
      writeFileSync(
        join(personalDir, "weekly", "other", "SKILL.md"),
        "---\nname: other\ndescription: Unrelated nested skill\n---\n\nDo not delete.\n",
      );

      const srcDir = join(root, "src-weekly");
      mkdirSync(srcDir, { recursive: true });
      writeFileSync(
        join(srcDir, "SKILL.md"),
        "---\nname: weekly\ndescription: Updated weekly\n---\n\nFresh grouped body.\n",
      );

      const previewGrouped = await previewSkillImport(
        { sourceKind: "directory", directoryPath: srcDir, conflictPolicy: "overwrite" },
        [],
        { personalDir },
      );
      expect(previewGrouped.candidates).toHaveLength(1);
      expect(previewGrouped.candidates[0]?.plannedAction).toBe("overwrite");
      expect(previewGrouped.candidates[0]?.plannedSlug).toBe("group/weekly");
      expect(previewGrouped.candidates[0]?.conflictWith?.skillId).toBe("personal:group/weekly");

      const execGrouped = await executeSkillImport(
        {
          sourceKind: "directory",
          directoryPath: srcDir,
          conflictPolicy: "overwrite",
          expectedPreviewFingerprint: previewGrouped.previewFingerprint,
        },
        { personalDir, existingSkills: [] },
      );
      expect(execGrouped.report.summary.overwritten).toBe(1);
      expect(execGrouped.report.items[0]?.skillId).toBe("personal:group/weekly");
      expect(readFileSync(join(personalDir, "group", "weekly", "SKILL.md"), "utf8")).toContain(
        "Fresh grouped body.",
      );
      expect(readFileSync(join(personalDir, "weekly", "other", "SKILL.md"), "utf8")).toContain(
        "Do not delete.",
      );

      const groupOnlyPersonalDir = join(root, "personal-group-only");
      mkdirSync(join(groupOnlyPersonalDir, "weekly", "other"), { recursive: true });
      writeFileSync(
        join(groupOnlyPersonalDir, "weekly", "other", "SKILL.md"),
        "---\nname: other\ndescription: Nested only\n---\n\nStay safe.\n",
      );
      const previewGroupParent = await previewSkillImport(
        { sourceKind: "directory", directoryPath: srcDir, conflictPolicy: "overwrite" },
        [],
        { personalDir: groupOnlyPersonalDir },
      );
      expect(previewGroupParent.candidates[0]?.status).toBe("invalid");
      expect(previewGroupParent.candidates[0]?.plannedAction).toBe("invalid");
      const execGroupParent = await executeSkillImport(
        {
          sourceKind: "directory",
          directoryPath: srcDir,
          conflictPolicy: "overwrite",
          expectedPreviewFingerprint: previewGroupParent.previewFingerprint,
          selectedCandidateIds: [previewGroupParent.candidates[0]!.candidateId],
        },
        { personalDir: groupOnlyPersonalDir, existingSkills: [] },
      );
      expect(execGroupParent.report.summary.failed).toBe(1);
      expect(
        readFileSync(join(groupOnlyPersonalDir, "weekly", "other", "SKILL.md"), "utf8"),
      ).toContain("Stay safe.");

      const ambiguousPersonalDir = join(root, "personal-ambiguous");
      mkdirSync(join(ambiguousPersonalDir, "alpha"), { recursive: true });
      writeFileSync(
        join(ambiguousPersonalDir, "alpha", "SKILL.md"),
        "---\nname: weekly\ndescription: Named weekly in alpha\n---\n\nAlpha original.\n",
      );
      mkdirSync(join(ambiguousPersonalDir, "weekly"), { recursive: true });
      writeFileSync(
        join(ambiguousPersonalDir, "weekly", "SKILL.md"),
        "---\nname: another\ndescription: Named another in weekly\n---\n\nWeekly original.\n",
      );

      const previewAmbiguous = await previewSkillImport(
        { sourceKind: "directory", directoryPath: srcDir, conflictPolicy: "overwrite" },
        [],
        { personalDir: ambiguousPersonalDir },
      );
      expect(previewAmbiguous.candidates[0]?.status).toBe("invalid");
      expect(previewAmbiguous.candidates[0]?.error).toContain("歧义");
      const execAmbiguous = await executeSkillImport(
        {
          sourceKind: "directory",
          directoryPath: srcDir,
          conflictPolicy: "overwrite",
          expectedPreviewFingerprint: previewAmbiguous.previewFingerprint,
          selectedCandidateIds: [previewAmbiguous.candidates[0]!.candidateId],
        },
        { personalDir: ambiguousPersonalDir, existingSkills: [] },
      );
      expect(execAmbiguous.report.summary.failed).toBe(1);
      expect(readFileSync(join(ambiguousPersonalDir, "alpha", "SKILL.md"), "utf8")).toContain(
        "Alpha original.",
      );
      expect(readFileSync(join(ambiguousPersonalDir, "weekly", "SKILL.md"), "utf8")).toContain(
        "Weekly original.",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects same-path, ancestor, descendant, and batch cross-overlapping source and target directories without losing source files", async () => {
    const root = mkdtempSync(join(tmpdir(), "xtwork-p1-4-"));
    try {
      const personalDir = join(root, "personal");
      const sameSkillDir = join(personalDir, "demo");
      mkdirSync(join(sameSkillDir, "dist"), { recursive: true });
      writeFileSync(
        join(sameSkillDir, "SKILL.md"),
        "---\nname: demo\ndescription: Self skill\n---\n\nOriginal demo.\n",
      );
      writeFileSync(join(sameSkillDir, "dist", "source.txt"), "CRITICAL_SOURCE_FILE");

      const previewSame = await previewSkillImport(
        { sourceKind: "directory", directoryPath: sameSkillDir, conflictPolicy: "overwrite" },
        [],
        { personalDir },
      );
      expect(previewSame.candidates[0]?.status).toBe("invalid");
      const execSame = await executeSkillImport(
        {
          sourceKind: "directory",
          directoryPath: sameSkillDir,
          conflictPolicy: "overwrite",
          expectedPreviewFingerprint: previewSame.previewFingerprint,
          selectedCandidateIds: [previewSame.candidates[0]!.candidateId],
        },
        { personalDir, existingSkills: [] },
      );
      expect(execSame.report.summary.failed).toBe(1);
      expect(readFileSync(join(sameSkillDir, "dist", "source.txt"), "utf8")).toBe(
        "CRITICAL_SOURCE_FILE",
      );
      expect(readFileSync(join(sameSkillDir, "SKILL.md"), "utf8")).toContain("Original demo.");

      const ancestorRoot = join(root, "ancestor-case");
      const nestedPersonalDir = join(ancestorRoot, "skills");
      mkdirSync(nestedPersonalDir, { recursive: true });
      writeFileSync(
        join(ancestorRoot, "SKILL.md"),
        "---\nname: root-skill\ndescription: Ancestor of personalDir\n---\n\nKeep ancestor.\n",
      );
      const previewAncestor = await previewSkillImport(
        { sourceKind: "directory", directoryPath: ancestorRoot, conflictPolicy: "overwrite" },
        [],
        { personalDir: nestedPersonalDir },
      );
      expect(previewAncestor.candidates[0]?.status).toBe("invalid");
      const execAncestor = await executeSkillImport(
        {
          sourceKind: "directory",
          directoryPath: ancestorRoot,
          conflictPolicy: "overwrite",
          expectedPreviewFingerprint: previewAncestor.previewFingerprint,
          selectedCandidateIds: [previewAncestor.candidates[0]!.candidateId],
        },
        { personalDir: nestedPersonalDir, existingSkills: [] },
      );
      expect(execAncestor.report.summary.failed).toBe(1);
      expect(readFileSync(join(ancestorRoot, "SKILL.md"), "utf8")).toContain("Keep ancestor.");

      const childSourceDir = join(sameSkillDir, "sub-source");
      mkdirSync(childSourceDir, { recursive: true });
      writeFileSync(
        join(childSourceDir, "SKILL.md"),
        "---\nname: demo\ndescription: Descendant source targeting parent\n---\n\nChild content.\n",
      );
      const previewDescendant = await previewSkillImport(
        { sourceKind: "directory", directoryPath: childSourceDir, conflictPolicy: "overwrite" },
        [],
        { personalDir },
      );
      expect(previewDescendant.candidates[0]?.status).toBe("invalid");
      expect(readFileSync(join(childSourceDir, "SKILL.md"), "utf8")).toContain("Child content.");

      const batchPersonalDir = join(root, "batch-personal");
      const alphaDir = join(batchPersonalDir, "alpha");
      const betaDir = join(batchPersonalDir, "beta");
      mkdirSync(alphaDir, { recursive: true });
      mkdirSync(betaDir, { recursive: true });
      writeFileSync(
        join(alphaDir, "SKILL.md"),
        "---\nname: beta\ndescription: Alpha writes beta\n---\n\nAlpha payload.\n",
      );
      writeFileSync(
        join(betaDir, "SKILL.md"),
        "---\nname: alpha\ndescription: Beta writes alpha\n---\n\nBeta payload.\n",
      );
      const previewBatch = await previewSkillImport(
        {
          sourceKind: "directories",
          directoryPaths: [alphaDir, betaDir],
          conflictPolicy: "overwrite",
        },
        [],
        { personalDir: batchPersonalDir },
      );
      expect(previewBatch.candidates.every((c) => c.status === "invalid")).toBe(true);
      const execBatch = await executeSkillImport(
        {
          sourceKind: "directories",
          directoryPaths: [alphaDir, betaDir],
          conflictPolicy: "overwrite",
          expectedPreviewFingerprint: previewBatch.previewFingerprint,
          selectedCandidateIds: previewBatch.candidates.map((c) => c.candidateId),
        },
        { personalDir: batchPersonalDir, existingSkills: [] },
      );
      expect(execBatch.report.summary.failed).toBe(2);
      expect(readFileSync(join(alphaDir, "SKILL.md"), "utf8")).toContain("Alpha payload.");
      expect(readFileSync(join(betaDir, "SKILL.md"), "utf8")).toContain("Beta payload.");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("detects live disk edits to target SKILL.md after preview and rejects overwrite with 409", async () => {
    const root = mkdtempSync(join(tmpdir(), "xtwork-p1-5-"));
    try {
      const personalDir = join(root, "personal");
      const srcDir = join(root, "src");
      mkdirSync(join(personalDir, "live-skill"), { recursive: true });
      writeFileSync(
        join(personalDir, "live-skill", "SKILL.md"),
        "---\nname: live-skill\ndescription: Version 1\n---\n\nOriginal V1.\n",
      );
      mkdirSync(srcDir, { recursive: true });
      writeFileSync(
        join(srcDir, "SKILL.md"),
        "---\nname: live-skill\ndescription: Imported version\n---\n\nImported body.\n",
      );

      const preview = await previewSkillImport(
        { sourceKind: "directory", directoryPath: srcDir, conflictPolicy: "overwrite" },
        [],
        { personalDir },
      );

      writeFileSync(
        join(personalDir, "live-skill", "SKILL.md"),
        "---\nname: live-skill\ndescription: User live edit V2\n---\n\nUser unsaved V2 content.\n",
      );

      await expect(
        executeSkillImport(
          {
            sourceKind: "directory",
            directoryPath: srcDir,
            conflictPolicy: "overwrite",
            expectedPreviewFingerprint: preview.previewFingerprint,
          },
          { personalDir, existingSkills: [] },
        ),
      ).rejects.toMatchObject({ code: "PREVIEW_DRIFTED", status: 409 });

      expect(readFileSync(join(personalDir, "live-skill", "SKILL.md"), "utf8")).toContain(
        "User unsaved V2 content.",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses writes when personalDir itself is a symlink to an external directory", async () => {
    const root = mkdtempSync(join(tmpdir(), "xtwork-p1-6-"));
    try {
      const outsideDir = join(root, "outside");
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(join(outsideDir, "sentinel.txt"), "OUTSIDE_INTACT");

      const symlinkPersonalDir = join(root, "personal-link");
      symlinkSync(outsideDir, symlinkPersonalDir, "dir");

      const srcDir = join(root, "src");
      mkdirSync(srcDir, { recursive: true });
      writeFileSync(
        join(srcDir, "SKILL.md"),
        "---\nname: escaped-skill\ndescription: Should not land outside\n---\n\nBody.\n",
      );

      const preview = await previewSkillImport(
        { sourceKind: "directory", directoryPath: srcDir, conflictPolicy: "skip" },
        [],
        { personalDir: symlinkPersonalDir },
      );

      await expect(
        executeSkillImport(
          {
            sourceKind: "directory",
            directoryPath: srcDir,
            conflictPolicy: "skip",
            expectedPreviewFingerprint: preview.previewFingerprint,
          },
          { personalDir: symlinkPersonalDir, existingSkills: [] },
        ),
      ).rejects.toMatchObject({ code: "SYMLINK_BLOCKED" });

      expect(existsSync(join(outsideDir, "escaped-skill"))).toBe(false);
      expect(readFileSync(join(outsideDir, "sentinel.txt"), "utf8")).toBe("OUTSIDE_INTACT");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects ZIP archives with case-insensitive path collisions, duplicates, or file/dir conflicts and isolates bad archives in mixed batches", async () => {
    const root = mkdtempSync(join(tmpdir(), "xtwork-p1-7-"));
    try {
      const personalDir = join(root, "personal");
      const caseClashZip = buildTestZip([
        {
          name: "MySkill/SKILL.md",
          content: "---\nname: my-skill-a\ndescription: First\n---\n\nFirst.\n",
        },
        {
          name: "MySkill/extra.txt",
          content: "extra payload",
        },
        {
          name: "myskill/SKILL.md",
          content: "---\nname: my-skill-b\ndescription: Second\n---\n\nSecond.\n",
        },
      ]);

      await expect(extractArchiveToPrivateTempDir("clash.zip", caseClashZip)).rejects.toMatchObject({
        code: "INVALID_ARCHIVE",
      });
      await expect(
        previewSkillImport(
          {
            sourceKind: "archive",
            archives: [{ name: "clash.zip", bytes: caseClashZip }],
          },
          [],
          { personalDir },
        ),
      ).rejects.toMatchObject({ code: "INVALID_ARCHIVE" });

      const dupEntryZip = buildTestZip([
        { name: "dup/SKILL.md", content: "---\nname: dup\ndescription: One\n---\n" },
        { name: "dup/SKILL.md", content: "---\nname: dup\ndescription: Two\n---\n" },
      ]);
      await expect(extractArchiveToPrivateTempDir("dup.zip", dupEntryZip)).rejects.toMatchObject({
        code: "INVALID_ARCHIVE",
      });

      const fileVsDirZip = buildTestZip([
        { name: "conflict/item", content: "file content" },
        { name: "conflict/item/SKILL.md", content: "---\nname: item\ndescription: Dir\n---\n" },
      ]);
      await expect(extractArchiveToPrivateTempDir("fvd.zip", fileVsDirZip)).rejects.toMatchObject({
        code: "INVALID_ARCHIVE",
      });

      const goodZip = buildTestZip([
        {
          name: "clean-skill/SKILL.md",
          content: "---\nname: clean-skill\ndescription: Clean\n---\n\nClean body.\n",
        },
      ]);
      const mixedPreview = await previewSkillImport(
        {
          sourceKind: "archive",
          archives: [
            { name: "good.zip", bytes: goodZip },
            { name: "clash.zip", bytes: caseClashZip },
          ],
        },
        [],
        { personalDir },
      );
      expect(mixedPreview.warnings.some((w) => w.includes("clash.zip"))).toBe(true);
      const cleanCand = mixedPreview.candidates.find((c) => c.name === "clean-skill");
      const badCand = mixedPreview.candidates.find((c) => c.sourceDisplayPath === "clash.zip");
      expect(cleanCand?.status).toBe("ready");
      expect(badCand?.status).toBe("invalid");
      expect(mixedPreview.candidates.some((c) => c.name === "my-skill-a" || c.name === "my-skill-b")).toBe(
        false,
      );

      const mixedExec = await executeSkillImport(
        {
          sourceKind: "archive",
          archives: [
            { name: "good.zip", bytes: goodZip },
            { name: "clash.zip", bytes: caseClashZip },
          ],
          expectedPreviewFingerprint: mixedPreview.previewFingerprint,
        },
        { personalDir, existingSkills: [] },
      );
      expect(mixedExec.report.summary.imported).toBe(1);
      expect(existsSync(join(personalDir, "clean-skill", "SKILL.md"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("produces deterministic names and fingerprints for root-level nameless ZIP SKILL.md, blocks trailing whitespace paths, and rejects hardlinked companion files", async () => {
    const root = mkdtempSync(join(tmpdir(), "xtwork-p2-guards-"));
    try {
      const personalDir = join(root, "personal");
      const rootNamelessZip = buildTestZip([
        {
          name: "SKILL.md",
          content: "Just plain instructions without frontmatter or heading.\n",
        },
      ]);

      const preview1 = await previewSkillImport(
        {
          sourceKind: "archive",
          archives: [{ name: "stable-pack.zip", bytes: rootNamelessZip }],
        },
        [],
        { personalDir },
      );
      const preview2 = await previewSkillImport(
        {
          sourceKind: "archive",
          archives: [{ name: "stable-pack.zip", bytes: rootNamelessZip }],
        },
        [],
        { personalDir },
      );
      expect(preview1.candidates[0]?.name).toBe("stable-pack");
      expect(preview1.candidates[0]?.targetSlug).toBe("stable-pack");
      expect(preview1.previewFingerprint).toBe(preview2.previewFingerprint);

      const execRootZip = await executeSkillImport(
        {
          sourceKind: "archive",
          archives: [{ name: "stable-pack.zip", bytes: rootNamelessZip }],
          expectedPreviewFingerprint: preview1.previewFingerprint,
        },
        { personalDir, existingSkills: [] },
      );
      expect(execRootZip.report.summary.imported).toBe(1);
      expect(existsSync(join(personalDir, "stable-pack", "SKILL.md"))).toBe(true);

      const demoDir = join(root, "demo");
      mkdirSync(demoDir, { recursive: true });
      await expect(assertSafeLocalSourcePath(`${demoDir} `, "directory")).rejects.toMatchObject({
        code: "PATH_TRAVERSAL",
      });
      await expect(assertSafeLocalSourcePath(`${demoDir}.`, "directory")).rejects.toMatchObject({
        code: "PATH_TRAVERSAL",
      });

      const hardlinkSrc = join(root, "hardlink-skill");
      mkdirSync(hardlinkSrc, { recursive: true });
      writeFileSync(
        join(hardlinkSrc, "SKILL.md"),
        "---\nname: hardlink-skill\ndescription: Has hardlink\n---\n\nBody.\n",
      );
      const outsideSecret = join(root, "outside-secret.txt");
      writeFileSync(outsideSecret, "SECRET");
      linkSync(outsideSecret, join(hardlinkSrc, "hardlinked.txt"));

      const hardlinkPreview = await previewSkillImport(
        { sourceKind: "directory", directoryPath: hardlinkSrc },
        [],
        { personalDir },
      );
      expect(hardlinkPreview.candidates[0]?.status).toBe("invalid");
      expect(hardlinkPreview.candidates[0]?.error).toContain("硬链接");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses overwriting personal directories occupied by plain files or invalid SKILL.md while allowing safe rename copies", async () => {
    const root = mkdtempSync(join(tmpdir(), "xtwork-p1-1-occupied-"));
    try {
      const personalDir = join(root, "personal");
      const occupiedNotesDir = join(personalDir, "weekly");
      mkdirSync(occupiedNotesDir, { recursive: true });
      const notesPath = join(occupiedNotesDir, "notes.txt");
      writeFileSync(notesPath, "keep my personal notes\n", "utf8");

      const occupiedInvalidDir = join(personalDir, "broken-weekly");
      mkdirSync(occupiedInvalidDir, { recursive: true });
      const invalidManifestPath = join(occupiedInvalidDir, "SKILL.md");
      const invalidManifestContent = "---\nname: broken-weekly\n";
      writeFileSync(invalidManifestPath, invalidManifestContent, "utf8");

      const sourceRoot = join(root, "src");
      mkdirSync(join(sourceRoot, "weekly"), { recursive: true });
      writeFileSync(
        join(sourceRoot, "weekly", "SKILL.md"),
        "---\nname: weekly\ndescription: Weekly report skill\n---\n\nWeekly body.\n",
        "utf8",
      );
      mkdirSync(join(sourceRoot, "broken-weekly"), { recursive: true });
      writeFileSync(
        join(sourceRoot, "broken-weekly", "SKILL.md"),
        "---\nname: broken-weekly\ndescription: Broken weekly replacement\n---\n\nBroken body.\n",
        "utf8",
      );

      const overwritePreview = await previewSkillImport(
        {
          sourceKind: "directory",
          directoryPath: sourceRoot,
          conflictPolicy: "overwrite",
        },
        [],
        { personalDir },
      );
      expect(overwritePreview.summary.conflicts).toBe(2);
      expect(overwritePreview.summary.ready).toBe(0);
      expect(overwritePreview.summary.invalid).toBe(2);
      expect(overwritePreview.summary.selectedDefault).toBe(0);

      for (const candidate of overwritePreview.candidates) {
        expect(candidate.status).toBe("invalid");
        expect(candidate.plannedAction).toBe("invalid");
        expect(candidate.defaultSelected).toBe(false);
        expect(candidate.conflictWith).toBeDefined();
        expect(candidate.error).toContain("非技能文件");
        expect(candidate.error).toContain("另存副本");
      }

      const forcedOverwriteReport = await executeSkillImport(
        {
          sourceKind: "directory",
          directoryPath: sourceRoot,
          conflictPolicy: "overwrite",
          expectedPreviewFingerprint: overwritePreview.previewFingerprint,
          selectedCandidateIds: overwritePreview.candidates.map((c) => c.candidateId),
        },
        { personalDir, existingSkills: [] },
      );
      expect(forcedOverwriteReport.report.summary.failed).toBe(2);
      expect(forcedOverwriteReport.report.summary.overwritten).toBe(0);
      expect(forcedOverwriteReport.report.summary.imported).toBe(0);
      expect(readFileSync(notesPath, "utf8")).toBe("keep my personal notes\n");
      expect(existsSync(join(occupiedNotesDir, "SKILL.md"))).toBe(false);
      expect(readFileSync(invalidManifestPath, "utf8")).toBe(invalidManifestContent);

      const skipPreview = await previewSkillImport(
        {
          sourceKind: "directory",
          directoryPath: sourceRoot,
          conflictPolicy: "skip",
        },
        [],
        { personalDir },
      );
      expect(skipPreview.summary.conflicts).toBe(2);
      for (const candidate of skipPreview.candidates) {
        expect(candidate.conflictWith).toBeDefined();
        expect(candidate.plannedAction).toBe("skip");
        expect(candidate.defaultSelected).toBe(false);
      }

      const renamePreview = await previewSkillImport(
        {
          sourceKind: "directory",
          directoryPath: sourceRoot,
          conflictPolicy: "rename",
        },
        [],
        { personalDir },
      );
      expect(renamePreview.summary.conflicts).toBe(2);
      const weeklyRename = renamePreview.candidates.find((c) => c.name === "weekly");
      const brokenRename = renamePreview.candidates.find((c) => c.name === "broken-weekly");
      expect(weeklyRename?.conflictWith).toBeDefined();
      expect(weeklyRename?.plannedAction).toBe("rename");
      expect(weeklyRename?.plannedSlug).toBe("weekly-2");
      expect(brokenRename?.conflictWith).toBeDefined();
      expect(brokenRename?.plannedAction).toBe("rename");
      expect(brokenRename?.plannedSlug).toBe("broken-weekly-2");

      const renameResult = await executeSkillImport(
        {
          sourceKind: "directory",
          directoryPath: sourceRoot,
          conflictPolicy: "rename",
          expectedPreviewFingerprint: renamePreview.previewFingerprint,
        },
        { personalDir, existingSkills: [] },
      );
      expect(renameResult.report.summary.renamed).toBe(2);
      expect(renameResult.report.summary.failed).toBe(0);
      expect(existsSync(join(personalDir, "weekly-2", "SKILL.md"))).toBe(true);
      expect(existsSync(join(personalDir, "broken-weekly-2", "SKILL.md"))).toBe(true);
      expect(readFileSync(notesPath, "utf8")).toBe("keep my personal notes\n");
      expect(readFileSync(invalidManifestPath, "utf8")).toBe(invalidManifestContent);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("blocks archive overwrites when any original local .zip/.skill path (including unchecked siblings) resides inside the target directory", async () => {
    const root = mkdtempSync(join(tmpdir(), "xtwork-p1-4-archive-overlap-"));
    try {
      const personalDir = join(root, "personal");
      const weeklyDir = join(personalDir, "weekly");
      mkdirSync(weeklyDir, { recursive: true });
      const originalSkillContent =
        "---\nname: weekly\ndescription: Existing personal weekly\n---\n\nOriginal weekly body.\n";
      writeFileSync(join(weeklyDir, "SKILL.md"), originalSkillContent, "utf8");

      const updatedWeeklyZipBytes = buildTestZip([
        {
          name: "weekly/SKILL.md",
          content:
            "---\nname: weekly\ndescription: Updated weekly from zip\n---\n\nUpdated weekly body.\n",
        },
      ]);
      const unrelatedZipBytes = buildTestZip([
        {
          name: "unrelated/SKILL.md",
          content:
            "---\nname: unrelated\ndescription: Unrelated skill in zip\n---\n\nUnrelated body.\n",
        },
      ]);

      const inTargetWeeklyZipPath = join(weeklyDir, "weekly.zip");
      writeFileSync(inTargetWeeklyZipPath, updatedWeeklyZipBytes);

      const selfArchivePreview = await previewSkillImport(
        {
          sourceKind: "archive",
          archivePaths: [inTargetWeeklyZipPath],
          conflictPolicy: "overwrite",
        },
        [],
        { personalDir },
      );
      expect(selfArchivePreview.candidates).toHaveLength(1);
      expect(selfArchivePreview.candidates[0]?.status).toBe("invalid");
      expect(selfArchivePreview.candidates[0]?.plannedAction).toBe("invalid");
      expect(selfArchivePreview.candidates[0]?.defaultSelected).toBe(false);
      expect(selfArchivePreview.candidates[0]?.error).toContain("路径重叠");

      const selfArchiveExec = await executeSkillImport(
        {
          sourceKind: "archive",
          archivePaths: [inTargetWeeklyZipPath],
          conflictPolicy: "overwrite",
          expectedPreviewFingerprint: selfArchivePreview.previewFingerprint,
          selectedCandidateIds: [selfArchivePreview.candidates[0]!.candidateId],
        },
        { personalDir, existingSkills: [] },
      );
      expect(selfArchiveExec.report.summary.failed).toBe(1);
      expect(selfArchiveExec.report.summary.overwritten).toBe(0);
      expect(readFileSync(inTargetWeeklyZipPath).equals(updatedWeeklyZipBytes)).toBe(true);
      expect(readFileSync(join(weeklyDir, "SKILL.md"), "utf8")).toBe(originalSkillContent);

      const externalDir = join(root, "external");
      mkdirSync(externalDir, { recursive: true });
      const externalWeeklyZipPath = join(externalDir, "weekly.zip");
      writeFileSync(externalWeeklyZipPath, updatedWeeklyZipBytes);

      const inTargetUnrelatedZipPath = join(weeklyDir, "unrelated.zip");
      writeFileSync(inTargetUnrelatedZipPath, unrelatedZipBytes);

      const mixedArchivePreview = await previewSkillImport(
        {
          sourceKind: "archive",
          archivePaths: [externalWeeklyZipPath, inTargetUnrelatedZipPath],
          conflictPolicy: "overwrite",
        },
        [],
        { personalDir },
      );
      const weeklyCandidate = mixedArchivePreview.candidates.find((c) => c.name === "weekly");
      const unrelatedCandidate = mixedArchivePreview.candidates.find((c) => c.name === "unrelated");
      expect(weeklyCandidate?.status).toBe("invalid");
      expect(weeklyCandidate?.plannedAction).toBe("invalid");
      expect(weeklyCandidate?.defaultSelected).toBe(false);
      expect(weeklyCandidate?.error).toContain("路径重叠");
      expect(unrelatedCandidate).toBeDefined();

      const mixedArchiveExec = await executeSkillImport(
        {
          sourceKind: "archive",
          archivePaths: [externalWeeklyZipPath, inTargetUnrelatedZipPath],
          conflictPolicy: "overwrite",
          expectedPreviewFingerprint: mixedArchivePreview.previewFingerprint,
          selectedCandidateIds: [weeklyCandidate!.candidateId],
        },
        { personalDir, existingSkills: [] },
      );
      expect(mixedArchiveExec.report.summary.failed).toBe(1);
      expect(mixedArchiveExec.report.summary.overwritten).toBe(0);
      expect(readFileSync(inTargetWeeklyZipPath).equals(updatedWeeklyZipBytes)).toBe(true);
      expect(readFileSync(inTargetUnrelatedZipPath).equals(unrelatedZipBytes)).toBe(true);
      expect(readFileSync(externalWeeklyZipPath).equals(updatedWeeklyZipBytes)).toBe(true);
      expect(readFileSync(join(weeklyDir, "SKILL.md"), "utf8")).toBe(originalSkillContent);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
