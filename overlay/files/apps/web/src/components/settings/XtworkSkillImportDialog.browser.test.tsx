import "~/index.css";
import type {
  SkillImportConflictPolicy,
  SkillImportPreviewResult,
  SkillImportReport,
} from "@t3tools/shared/xtworkSkills";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { XtworkSkillImportDialog } from "./XtworkSkillImportDialog";

vi.mock("../../environments/primary/desktopAuth", () => ({
  readDesktopPrimaryBearerToken: async () => "test-skills-bearer",
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makePreview(policy: SkillImportConflictPolicy, fp = "fp-1"): SkillImportPreviewResult {
  return {
    sourceKind: "directory",
    previewFingerprint: fp,
    conflictPolicy: policy,
    preserveLegacyDisabledState: true,
    warnings: [],
    candidates: [
      {
        candidateId: "cand-ok",
        name: "周报生成",
        description: "汇总本周研发进展",
        targetSlug: "skill-12345678",
        sourcePath: "/Users/test/Downloads/weekly",
        sourceDisplayPath: "/Users/test/Downloads/weekly",
        sourceFileName: "skill.md",
        originKind: "folder",
        companionFileCount: 2,
        encoding: "gb18030",
        status: "needs_repair",
        defaultSelected: true,
        plannedAction: "import",
        plannedSlug: "skill-12345678",
        repairs: ["missing_frontmatter"],
        warnings: ["源文件为 GBK/GB18030 编码，导入时将转换为 UTF-8（不改动源文件）"],
        contentFingerprint: "cfp-1",
      },
      {
        candidateId: "cand-conflict",
        name: "weekly-report",
        description: "团队周报模板",
        targetSlug: "weekly-report",
        sourcePath: "/Users/test/Downloads/weekly-report",
        sourceDisplayPath: "/Users/test/Downloads/weekly-report",
        sourceFileName: "SKILL.md",
        originKind: "folder",
        companionFileCount: 0,
        encoding: "utf-8",
        status: "ready",
        defaultSelected: policy !== "skip",
        conflictWith: {
          skillId: "personal:weekly-report",
          name: "weekly-report",
          source: "personal",
          slug: "weekly-report",
        },
        plannedAction: policy === "skip" ? "skip" : policy === "overwrite" ? "overwrite" : "rename",
        plannedSlug: policy === "rename" ? "weekly-report-2" : "weekly-report",
        repairs: [],
        warnings: [],
        contentFingerprint: "cfp-2",
      },
    ],
    summary: {
      total: 2,
      ready: 1,
      needsRepair: 1,
      invalid: 0,
      conflicts: 1,
      selectedDefault: policy === "skip" ? 1 : 2,
    },
  };
}

it("previews picked directory, switches conflict policy, handles partial failure with retry, and fits 360px viewport", async () => {
  await page.viewport(360, 720);
  const pickFolder = vi.fn(async () => "/Users/test/Downloads/skills-pack");
  const pickFolders = vi.fn(async () => ["/Users/test/Downloads/a", "/Users/test/Downloads/b"]);
  const pickFiles = vi.fn(async () => ["/Users/test/Downloads/bundle.skill"]);

  vi.stubGlobal("desktopBridge", {
    xtwork: true,
    pickFolder,
    pickFolders,
    pickFiles,
  });

  let executeCalls = 0;
  const previewBodies: Array<Record<string, unknown>> = [];
  const executeBodies: Array<Record<string, unknown>> = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.endsWith("/api/xtwork/skills/import/preview")) {
        previewBodies.push(body);
        const policy = (body.conflictPolicy as SkillImportConflictPolicy | undefined) ?? "skip";
        return Response.json(makePreview(policy, `fp-${previewBodies.length}`));
      }
      if (url.endsWith("/api/xtwork/skills/import/execute")) {
        executeCalls += 1;
        executeBodies.push(body);
        if (executeCalls === 1) {
          const partialReport: SkillImportReport = {
            previewFingerprint: String(body.expectedPreviewFingerprint),
            conflictPolicy: "rename",
            summary: {
              total: 2,
              imported: 1,
              overwritten: 0,
              renamed: 0,
              skipped: 0,
              failed: 1,
            },
            items: [
              {
                candidateId: "cand-ok",
                name: "周报生成",
                slug: "skill-12345678",
                skillId: "personal:skill-12345678",
                sourcePath: "/Users/test/Downloads/weekly",
                status: "imported",
                warnings: [],
              },
              {
                candidateId: "cand-conflict",
                name: "weekly-report",
                sourcePath: "/Users/test/Downloads/weekly-report",
                status: "failed",
                reason: "目标目录暂时被占用，请重试。",
                warnings: [],
              },
            ],
          };
          return Response.json(partialReport);
        }
        const retryReport: SkillImportReport = {
          previewFingerprint: String(body.expectedPreviewFingerprint),
          conflictPolicy: "rename",
          summary: {
            total: 1,
            imported: 0,
            overwritten: 0,
            renamed: 1,
            skipped: 0,
            failed: 0,
          },
          items: [
            {
              candidateId: "cand-conflict",
              name: "weekly-report-2",
              slug: "weekly-report-2",
              skillId: "personal:weekly-report-2",
              sourcePath: "/Users/test/Downloads/weekly-report",
              status: "renamed",
              warnings: [],
            },
          ],
        };
        return Response.json(retryReport);
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );

  await using screen = await render(
    <XtworkSkillImportDialog open onOpenChange={() => {}} />,
  );

  await userEvent.click(screen.getByTestId("skill-import-pick-directory"));
  await expect.element(screen.getByTestId("skill-import-preview")).toBeVisible();
  expect(pickFolder).toHaveBeenCalledTimes(1);

  await userEvent.click(screen.getByTestId("skill-import-policy-rename"));
  await expect.element(screen.getByText("另存副本")).toBeVisible();

  await userEvent.click(screen.getByTestId("skill-import-confirm"));
  await expect.element(screen.getByTestId("skill-import-report")).toBeVisible();
  await expect.element(screen.getByText("目标目录暂时被占用，请重试。")).toBeVisible();

  const reportItems = document.querySelectorAll('[data-testid^="skill-import-report-item-"]');
  expect(reportItems[0]?.getAttribute("data-testid")).toBe("skill-import-report-item-cand-conflict");

  await userEvent.click(screen.getByTestId("skill-import-retry-failed"));
  await expect.element(screen.getByText("已建副本")).toBeVisible();
  expect(previewBodies).toHaveLength(3);
  expect(executeBodies[0]?.expectedPreviewFingerprint).toBe("fp-2");
  expect(executeBodies[1]?.expectedPreviewFingerprint).toBe("fp-3");
  expect(executeBodies[1]?.selectedCandidateIds).toEqual(["cand-conflict"]);
});

it("displays conflict status instead of ready for occupied non-skill directories and in-batch duplicates", async () => {
  const pickFolder = vi.fn(async () => "/Users/test/Downloads/occupied-pack");
  vi.stubGlobal("desktopBridge", {
    xtwork: true,
    pickFolder,
    pickFolders: vi.fn(async () => []),
    pickFiles: vi.fn(async () => []),
  });

  const occupiedPreview: SkillImportPreviewResult = {
    sourceKind: "directory",
    previewFingerprint: "fp-occupied-1",
    conflictPolicy: "overwrite",
    preserveLegacyDisabledState: true,
    warnings: [],
    candidates: [
      {
        candidateId: "cand-occupied",
        name: "weekly",
        description: "Weekly skill",
        targetSlug: "weekly",
        sourcePath: "/Users/test/Downloads/occupied-pack/weekly",
        sourceDisplayPath: "weekly",
        sourceFileName: "SKILL.md",
        originKind: "folder",
        companionFileCount: 0,
        encoding: "utf-8",
        status: "invalid",
        defaultSelected: false,
        conflictWith: {
          skillId: "personal:weekly",
          name: "weekly",
          source: "personal",
          slug: "weekly",
        },
        plannedAction: "invalid",
        plannedSlug: "weekly",
        repairs: [],
        warnings: [],
        error: "目标目录「weekly」已被非技能文件或无效 SKILL.md 占用，已拒绝覆盖以避免误删现有文件。请跳过或改用「另存副本」。",
        contentFingerprint: "cfp-occ",
      },
      {
        candidateId: "cand-batch-dup",
        name: "batch-dup",
        description: "Batch duplicate skill",
        targetSlug: "batch-dup",
        sourcePath: "/Users/test/Downloads/occupied-pack/dup-2",
        sourceDisplayPath: "dup-2",
        sourceFileName: "SKILL.md",
        originKind: "folder",
        companionFileCount: 0,
        encoding: "utf-8",
        status: "ready",
        defaultSelected: false,
        plannedAction: "skip",
        plannedSlug: "batch-dup",
        repairs: [],
        warnings: ["本次待导入列表中存在同名或同目录项，按策略跳过重复项"],
        contentFingerprint: "cfp-dup",
      },
    ],
    summary: {
      total: 2,
      ready: 1,
      needsRepair: 0,
      invalid: 1,
      conflicts: 1,
      selectedDefault: 0,
    },
  };

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/skills/import/preview")) {
        return Response.json(occupiedPreview);
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );

  await using screen = await render(
    <XtworkSkillImportDialog open onOpenChange={() => {}} />,
  );

  await userEvent.click(screen.getByTestId("skill-import-pick-directory"));
  await expect.element(screen.getByTestId("skill-import-preview")).toBeVisible();
  await expect.element(screen.getByText("目录冲突")).toBeVisible();
  await expect.element(screen.getByText("同名跳过")).toBeVisible();
  await expect.element(screen.getByRole("checkbox", { name: "选择技能 weekly" })).toBeDisabled();
  expect(document.body.textContent).not.toContain("就绪");
  await expect.element(screen.getByRole("alert")).toBeVisible();
});
