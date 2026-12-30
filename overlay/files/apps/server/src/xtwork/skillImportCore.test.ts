// @effect-diagnostics nodeBuiltinImport:off
import {
  existsSync,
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
      );
      const hijackExec = await executeSkillImport(
        {
          sourceKind: "directory",
          directoryPath: hijackedSrc,
          conflictPolicy: "overwrite",
          expectedPreviewFingerprint: hijackPreview.previewFingerprint,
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
});
