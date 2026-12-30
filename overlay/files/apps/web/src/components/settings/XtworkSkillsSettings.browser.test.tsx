import "~/index.css";
import {
  DEFAULT_XTWORK_SKILLS_CONFIG,
  EXTERNAL_SKILL_FOLDER_SPECS,
  HIGH_ENABLED_SKILLS_WARNING_THRESHOLD,
  type ExternalSkillFolderKey,
  type SkillDetail,
  type SkillFolderStatus,
  type SkillsCatalogSnapshot,
  type SkillSourceId,
  type SkillSummary,
  type XtworkSkillsConfig,
} from "@t3tools/shared/xtworkSkills";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { XtworkSkillsSettings } from "./XtworkSkillsSettings";

vi.mock("../../environments/primary/desktopAuth", () => ({
  readDesktopPrimaryBearerToken: async () => "test-skills-bearer",
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type SkillFixture = SkillDetail;

function baseSkillFixtures(): SkillFixture[] {
  return [
    {
      id: "bundled:xiaotong-coach",
      name: "xiaotong-coach",
      description: "帮助用户高效拆解复杂任务并给出可执行方案",
      path: "~/.xtwork/runtime/pi/skills/xiaotong-coach/SKILL.md",
      filePath: "/app/runtime/pi/skills/xiaotong-coach/SKILL.md",
      source: "bundled",
      enabled: true,
      editable: false,
      deletable: false,
      updatedAt: "2026-12-10T08:00:00.000Z",
      content: "# Xiaotong Coach\n\nFollow structured reasoning steps.",
      fullContent: "---\nname: xiaotong-coach\ndescription: 帮助用户高效拆解复杂任务并给出可执行方案\n---\n\n# Xiaotong Coach\n\nFollow structured reasoning steps.",
    },
    {
      id: "personal:weekly-report",
      name: "weekly-report",
      description: "整理每周团队研发进展并生成结构化周报",
      path: "~/.xtwork/skills/weekly-report/SKILL.md",
      filePath: "/Users/test/.xtwork/skills/weekly-report/SKILL.md",
      source: "personal",
      enabled: true,
      editable: true,
      deletable: true,
      updatedAt: "2026-12-10T09:00:00.000Z",
      content: "# Weekly Report\n\nSummarize commits and milestones.",
      fullContent: "---\nname: weekly-report\ndescription: 整理每周团队研发进展并生成结构化周报\n---\n\n# Weekly Report\n\nSummarize commits and milestones.",
    },
    {
      id: "workbuddy:deploy-checker",
      name: "deploy-checker",
      description: "发布前检查环境变量与构建产物完整性",
      path: "~/.codebuddy/skills/deploy-checker/SKILL.md",
      filePath: "/Users/test/.codebuddy/skills/deploy-checker/SKILL.md",
      source: "workbuddy",
      enabled: true,
      editable: false,
      deletable: false,
      updatedAt: "2026-12-09T12:00:00.000Z",
      content: "# Deploy Checker\n\nVerify release checksums.",
      fullContent: "---\nname: deploy-checker\ndescription: 发布前检查环境变量与构建产物完整性\n---\n\n# Deploy Checker\n\nVerify release checksums.",
    },
    {
      id: "claude-code:sql-tuning",
      name: "sql-tuning",
      description: "分析慢查询执行计划并给出索引优化建议",
      path: "~/.claude/skills/sql-tuning/SKILL.md",
      filePath: "/Users/test/.claude/skills/sql-tuning/SKILL.md",
      source: "claude-code",
      enabled: false,
      editable: false,
      deletable: false,
      updatedAt: "2026-12-08T10:00:00.000Z",
      content: "# SQL Tuning\n\nInspect EXPLAIN ANALYZE output.",
      fullContent: "---\nname: sql-tuning\ndescription: 分析慢查询执行计划并给出索引优化建议\n---\n\n# SQL Tuning\n\nInspect EXPLAIN ANALYZE output.",
    },
  ];
}

function buildSnapshot(
  allFixtures: readonly SkillFixture[],
  config: XtworkSkillsConfig,
  warnings: readonly string[] = [],
): SkillsCatalogSnapshot {
  const folderBySource = new Map<SkillSourceId, ExternalSkillFolderKey>();
  for (const spec of EXTERNAL_SKILL_FOLDER_SPECS) {
    folderBySource.set(spec.source, spec.key);
  }
  const disabledSet = new Set(config.disabledSkillIds);

  const visibleSkills: SkillSummary[] = allFixtures
    .filter((item) => {
      const folderKey = folderBySource.get(item.source);
      if (folderKey && !config.folders[folderKey]) return false;
      return true;
    })
    .map(({ content: _content, fullContent: _fullContent, ...summary }) => ({
      ...summary,
      enabled: !disabledSet.has(summary.id),
    }));

  const countsBySource: Record<SkillSourceId, number> = {
    personal: 0,
    bundled: 0,
    workbuddy: 0,
    "claude-code": 0,
    codex: 0,
    agents: 0,
    "claude-plugins": 0,
  };
  for (const skill of visibleSkills) {
    countsBySource[skill.source] += 1;
  }

  const folders: SkillFolderStatus[] = EXTERNAL_SKILL_FOLDER_SPECS.map((spec) => {
    const count = allFixtures.filter((item) => item.source === spec.source).length;
    return {
      key: spec.key,
      source: spec.source,
      label: spec.label,
      displayPath: spec.displayPath,
      enabled: config.folders[spec.key],
      exists: count > 0,
      count: config.folders[spec.key] ? count : 0,
    };
  });

  return {
    skills: visibleSkills,
    countsBySource,
    enabledCount: visibleSkills.filter((item) => item.enabled).length,
    totalCount: visibleSkills.length,
    personalDir: "/Users/test/.xtwork/skills",
    folders,
    config,
    warnings,
  };
}

function createHoldOpenSseResponse(
  signal?: AbortSignal | null,
  onController?: (controller: ReadableStreamDefaultController<Uint8Array>) => void,
): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      onController?.(controller);
      if (signal) {
        const handleAbort = () => {
          try {
            controller.close();
          } catch {
            return;
          }
        };
        if (signal.aborted) {
          handleAbort();
        } else {
          signal.addEventListener("abort", handleAbort, { once: true });
        }
      }
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function parseUrl(input: RequestInfo | URL): URL {
  const raw =
    typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  return new URL(raw, "http://localhost");
}

it("renders catalog counts, filters by source chips and search query across name, description, and path, and supports keyboard shortcuts", async () => {
  const fixtures = baseSkillFixtures();
  const config: XtworkSkillsConfig = {
    ...DEFAULT_XTWORK_SKILLS_CONFIG,
    disabledSkillIds: ["claude-code:sql-tuning"],
  };

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = parseUrl(input);
      if (url.pathname === "/api/xtwork/skills/events") {
        return createHoldOpenSseResponse(init?.signal);
      }
      if (url.pathname === "/api/xtwork/skills" && (!init?.method || init.method === "GET")) {
        return Response.json(buildSnapshot(fixtures, config));
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );

  await using screen = await render(<XtworkSkillsSettings />);

  await expect.element(screen.getByTestId("skills-total-count")).toHaveTextContent("4 个技能可用");
  await expect.element(screen.getByTestId("skills-enabled-count")).toHaveTextContent("已启用 3");
  await expect.element(screen.getByTestId("skills-category-workbuddy")).toMatchTextContent("WorkBuddy");
  await expect.element(screen.getByTestId("skills-category-workbuddy")).toMatchTextContent("1");

  await screen.getByTestId("skills-category-workbuddy").click();
  await expect.element(screen.getByTestId("skill-card-workbuddy:deploy-checker")).toBeVisible();
  await expect.element(screen.getByTestId("skill-card-personal:weekly-report")).not.toBeInTheDocument();

  await screen.getByTestId("skills-category-all").click();
  await expect.element(screen.getByTestId("skill-card-personal:weekly-report")).toBeVisible();

  const searchInput = screen.getByTestId("skills-search-input");
  await userEvent.keyboard("/");
  await vi.waitFor(() => {
    expect(document.activeElement).toBe(searchInput.element());
  });

  await searchInput.fill("deploy-checker");
  await expect.element(screen.getByTestId("skill-card-workbuddy:deploy-checker")).toBeVisible();
  await expect.element(screen.getByTestId("skill-card-bundled:xiaotong-coach")).not.toBeInTheDocument();

  await searchInput.fill("索引优化");
  await expect.element(screen.getByTestId("skill-card-claude-code:sql-tuning")).toBeVisible();
  await expect.element(screen.getByTestId("skill-card-workbuddy:deploy-checker")).not.toBeInTheDocument();

  await searchInput.fill(".codebuddy/skills");
  await expect.element(screen.getByTestId("skill-card-workbuddy:deploy-checker")).toBeVisible();
  await expect.element(screen.getByTestId("skill-card-claude-code:sql-tuning")).not.toBeInTheDocument();

  await userEvent.keyboard("{Escape}");
  await expect.element(searchInput).toHaveValue("");
  await expect.element(screen.getByTestId("skill-card-bundled:xiaotong-coach")).toBeVisible();
});

it("persists external folder toggles, single skill toggles, and auto-extraction settings via API", async () => {
  const fixtures = baseSkillFixtures();
  let config: XtworkSkillsConfig = {
    ...DEFAULT_XTWORK_SKILLS_CONFIG,
    disabledSkillIds: ["claude-code:sql-tuning"],
  };
  const configPatches: Array<Record<string, unknown>> = [];
  const toggleCalls: Array<{ id: string; enabled: boolean }> = [];
  const authHeaders: string[] = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = parseUrl(input);
      const headers = new Headers(init?.headers);
      const auth = headers.get("Authorization");
      if (auth) authHeaders.push(auth);

      if (url.pathname === "/api/xtwork/skills/events") {
        return createHoldOpenSseResponse(init?.signal);
      }
      if (url.pathname === "/api/xtwork/skills" && (!init?.method || init.method === "GET")) {
        return Response.json(buildSnapshot(fixtures, config));
      }
      if (url.pathname === "/api/xtwork/skills/config" && init?.method === "PUT") {
        const patch = JSON.parse(String(init.body ?? "{}")) as {
          folders?: Partial<XtworkSkillsConfig["folders"]>;
          extraction?: Partial<XtworkSkillsConfig["extraction"]>;
        };
        configPatches.push(patch);
        config = {
          ...config,
          folders: patch.folders ? { ...config.folders, ...patch.folders } : config.folders,
          extraction: patch.extraction
            ? { ...config.extraction, ...patch.extraction }
            : config.extraction,
        };
        return Response.json(buildSnapshot(fixtures, config));
      }
      if (url.pathname.startsWith("/api/xtwork/skills/") && init?.method === "PUT") {
        const skillId = decodeURIComponent(url.pathname.slice("/api/xtwork/skills/".length));
        const body = JSON.parse(String(init.body ?? "{}")) as { enabled: boolean };
        toggleCalls.push({ id: skillId, enabled: body.enabled });
        const nextDisabled = body.enabled
          ? config.disabledSkillIds.filter((entry) => entry !== skillId)
          : [...new Set([...config.disabledSkillIds, skillId])];
        config = { ...config, disabledSkillIds: nextDisabled };
        return Response.json(buildSnapshot(fixtures, config));
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );

  await using screen = await render(<XtworkSkillsSettings />);

  await expect.element(screen.getByTestId("skill-card-workbuddy:deploy-checker")).toBeVisible();
  expect(authHeaders).toContain("Bearer test-skills-bearer");

  await screen.getByRole("switch", { name: "加载 WorkBuddy / CodeBuddy" }).click();
  await vi.waitFor(() => {
    expect(configPatches).toContainEqual({ folders: { workbuddy: false } });
  });
  await expect.element(screen.getByTestId("skill-card-workbuddy:deploy-checker")).not.toBeInTheDocument();
  await expect.element(screen.getByTestId("skills-total-count")).toHaveTextContent("3 个技能可用");

  await screen.getByRole("switch", { name: "启用技能 weekly-report" }).click();
  await vi.waitFor(() => {
    expect(toggleCalls).toContainEqual({ id: "personal:weekly-report", enabled: false });
  });
  await expect.element(screen.getByTestId("skills-enabled-count")).toHaveTextContent("已启用 1");

  const rangeSlider = screen.getByRole("slider", { name: "最少工具调用次数" });
  const autoSaveCheckbox = screen.getByRole("checkbox", { name: "自动保存提取的技能" });
  await expect.element(rangeSlider).toBeDisabled();
  await expect.element(autoSaveCheckbox).toBeDisabled();

  await screen.getByRole("switch", { name: "自动技能提取" }).click();
  await vi.waitFor(() => {
    expect(configPatches).toContainEqual({ extraction: { enabled: true } });
  });
  await expect.element(rangeSlider).toBeEnabled();
  await expect.element(autoSaveCheckbox).toBeEnabled();

  await rangeSlider.fill("12");
  await vi.waitFor(() => {
    expect(configPatches).toContainEqual({ extraction: { minToolCalls: 12 } });
  });
  await expect.element(screen.getByTestId("skills-min-tool-calls-value")).toHaveTextContent("12");

  await autoSaveCheckbox.click();
  await vi.waitFor(() => {
    expect(configPatches).toContainEqual({ extraction: { autoSave: true } });
  });

  await screen.getByRole("switch", { name: "自动技能提取" }).click();
  await vi.waitFor(() => {
    expect(configPatches).toContainEqual({ extraction: { enabled: false } });
  });
  await expect.element(rangeSlider).toBeDisabled();
  await expect.element(autoSaveCheckbox).toBeDisabled();
});

it("lazily loads and caches skill content, refreshes and opens personal folder, and requires confirmation only for deleting personal skills", async () => {
  let fixtures = baseSkillFixtures();
  const config: XtworkSkillsConfig = { ...DEFAULT_XTWORK_SKILLS_CONFIG };
  const detailRequests: string[] = [];
  const deleteRequests: string[] = [];
  let refreshCount = 0;
  let openFolderCount = 0;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = parseUrl(input);
      if (url.pathname === "/api/xtwork/skills/events") {
        return createHoldOpenSseResponse(init?.signal);
      }
      if (url.pathname === "/api/xtwork/skills" && (!init?.method || init.method === "GET")) {
        return Response.json(buildSnapshot(fixtures, config));
      }
      if (url.pathname === "/api/xtwork/skills/refresh" && init?.method === "POST") {
        refreshCount += 1;
        return Response.json({ snapshot: buildSnapshot(fixtures, config) });
      }
      if (url.pathname === "/api/xtwork/skills/open-folder" && init?.method === "POST") {
        openFolderCount += 1;
        return Response.json({ opened: true, path: "/Users/test/.xtwork/skills" });
      }
      if (url.pathname.startsWith("/api/xtwork/skills/") && (!init?.method || init.method === "GET")) {
        const skillId = decodeURIComponent(url.pathname.slice("/api/xtwork/skills/".length));
        detailRequests.push(skillId);
        const found = fixtures.find((item) => item.id === skillId);
        if (!found) return Response.json({ error: "not found" }, { status: 404 });
        return Response.json({ skill: found });
      }
      if (url.pathname.startsWith("/api/xtwork/skills/") && init?.method === "DELETE") {
        const skillId = decodeURIComponent(url.pathname.slice("/api/xtwork/skills/".length));
        deleteRequests.push(skillId);
        fixtures = fixtures.filter((item) => item.id !== skillId);
        return Response.json({ deletedId: skillId, snapshot: buildSnapshot(fixtures, config) });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );

  await using screen = await render(<XtworkSkillsSettings />);

  await expect.element(screen.getByTestId("skill-card-personal:weekly-report")).toBeVisible();
  expect(detailRequests).toEqual([]);

  const viewBtn = screen.getByTestId("skill-view-content-personal:weekly-report");
  await viewBtn.click();
  await expect.element(screen.getByTestId("skill-content-personal:weekly-report")).toMatchTextContent(
    "Summarize commits and milestones.",
  );
  expect(detailRequests).toEqual(["personal:weekly-report"]);

  await viewBtn.click();
  await expect.element(screen.getByTestId("skill-detail-panel-personal:weekly-report")).not.toBeInTheDocument();
  await viewBtn.click();
  await expect.element(screen.getByTestId("skill-content-personal:weekly-report")).toBeVisible();
  expect(detailRequests).toEqual(["personal:weekly-report"]);

  await screen.getByRole("button", { name: "刷新" }).click();
  await vi.waitFor(() => {
    expect(refreshCount).toBe(1);
    expect(detailRequests).toEqual(["personal:weekly-report", "personal:weekly-report"]);
  });

  await screen.getByRole("button", { name: "打开文件夹" }).click();
  await vi.waitFor(() => {
    expect(openFolderCount).toBe(1);
  });

  await expect.element(screen.getByTestId("skill-delete-bundled:xiaotong-coach")).not.toBeInTheDocument();
  await expect.element(screen.getByTestId("skill-delete-workbuddy:deploy-checker")).not.toBeInTheDocument();

  await screen.getByTestId("skill-delete-personal:weekly-report").click();
  await expect.element(screen.getByTestId("skill-confirm-delete-personal:weekly-report")).toBeVisible();
  expect(deleteRequests).toEqual([]);

  await screen.getByRole("button", { name: "取消" }).click();
  expect(deleteRequests).toEqual([]);

  await screen.getByTestId("skill-delete-personal:weekly-report").click();
  await screen.getByTestId("skill-confirm-delete-personal:weekly-report").click();
  await vi.waitFor(() => {
    expect(deleteRequests).toEqual(["personal:weekly-report"]);
  });
  await expect.element(screen.getByTestId("skill-card-personal:weekly-report")).not.toBeInTheDocument();
});

it("shows high-enabled-skills notice when threshold is exceeded and reloads catalog on SSE skills_changed events", async () => {
  const manySkills: SkillFixture[] = Array.from(
    { length: HIGH_ENABLED_SKILLS_WARNING_THRESHOLD + 1 },
    (_, index) => ({
      id: `personal:skill-${index + 1}`,
      name: `skill-${index + 1}`,
      description: `Skill description ${index + 1}`,
      path: `~/.xtwork/skills/skill-${index + 1}/SKILL.md`,
      filePath: `/Users/test/.xtwork/skills/skill-${index + 1}/SKILL.md`,
      source: "personal" as const,
      enabled: true,
      editable: true,
      deletable: true,
      updatedAt: "2026-12-10T08:00:00.000Z",
      content: `# Skill ${index + 1}`,
      fullContent: `---\nname: skill-${index + 1}\ndescription: Skill description ${index + 1}\n---\n\n# Skill ${index + 1}`,
    }),
  );
  let currentFixtures = manySkills;
  const config: XtworkSkillsConfig = { ...DEFAULT_XTWORK_SKILLS_CONFIG };
  let sseController: ReadableStreamDefaultController<Uint8Array> | null = null;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = parseUrl(input);
      if (url.pathname === "/api/xtwork/skills/events") {
        return createHoldOpenSseResponse(init?.signal, (controller) => {
          sseController = controller;
        });
      }
      if (url.pathname === "/api/xtwork/skills" && (!init?.method || init.method === "GET")) {
        return Response.json(buildSnapshot(currentFixtures, config));
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );

  await using screen = await render(<XtworkSkillsSettings />);

  await expect.element(screen.getByTestId("skills-high-enabled-warning")).toBeVisible();
  await expect.element(screen.getByTestId("skills-total-count")).toHaveTextContent(
    `${HIGH_ENABLED_SKILLS_WARNING_THRESHOLD + 1} 个技能可用`,
  );

  currentFixtures = [
    ...currentFixtures,
    {
      id: "personal:live-added-skill",
      name: "live-added-skill",
      description: "通过 SSE 实时刷新的新技能",
      path: "~/.xtwork/skills/live-added-skill/SKILL.md",
      filePath: "/Users/test/.xtwork/skills/live-added-skill/SKILL.md",
      source: "personal",
      enabled: true,
      editable: true,
      deletable: true,
      updatedAt: "2026-12-10T10:00:00.000Z",
      content: "# Live Added Skill",
      fullContent: "---\nname: live-added-skill\ndescription: 通过 SSE 实时刷新的新技能\n---\n\n# Live Added Skill",
    },
  ];

  await vi.waitFor(() => {
    expect(sseController).not.toBeNull();
  });
  sseController!.enqueue(
    new TextEncoder().encode(
      `data: ${JSON.stringify({ type: "skills_changed", timestamp: "2026-12-10T10:00:01.000Z", reason: "fs_watch" })}\n\n`,
    ),
  );

  await expect.element(screen.getByTestId("skill-card-personal:live-added-skill")).toBeVisible();
});

it("shows collapsible diagnostics bar only when skipped or shadowed items exist and opens the batch import dialog", async () => {
  const fixtures = baseSkillFixtures();
  const config: XtworkSkillsConfig = { ...DEFAULT_XTWORK_SKILLS_CONFIG };
  const snapshotWithDiagnostics: SkillsCatalogSnapshot = {
    ...buildSnapshot(fixtures, config),
    diagnostics: {
      skipped: [
        {
          path: "/Users/test/.xtwork/skills/broken-skill/SKILL.md",
          source: "personal",
          code: "invalid_frontmatter",
          reason: "SKILL.md 格式不符合规范，可通过「导入技能」自动修复。",
        },
      ],
      shadowed: [
        {
          name: "weekly-report",
          winnerSource: "personal",
          winnerPath: "/Users/test/.xtwork/skills/weekly-report",
          shadowedSource: "codex",
          shadowedPath: "/Users/test/.codex/skills/weekly-report",
        },
      ],
    },
  };

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = parseUrl(input);
      if (url.pathname === "/api/xtwork/skills/events") {
        return createHoldOpenSseResponse(init?.signal);
      }
      if (url.pathname === "/api/xtwork/skills" && (!init?.method || init.method === "GET")) {
        return Response.json(snapshotWithDiagnostics);
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );

  await using screen = await render(<XtworkSkillsSettings />);

  const diagBar = screen.getByTestId("skills-diagnostics-bar");
  await expect.element(diagBar).toBeVisible();
  await expect
    .element(diagBar.getByText("已跳过 1 个无效技能 · 1 个同名技能被高优先级覆盖"))
    .toBeVisible();

  await userEvent.click(diagBar.getByText("查看详情"));
  await expect.element(screen.getByText(/Codex CLI 被 个人技能 覆盖/)).toBeVisible();

  await userEvent.click(screen.getByTestId("skills-import-button"));
  await expect.element(screen.getByTestId("skill-import-dialog")).toBeVisible();
});
