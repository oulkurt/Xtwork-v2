import "~/index.css";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { EnvironmentId } from "@t3tools/contracts";
import { render } from "../../../test/render";
import { LeaderSidebarSlot } from "./LeaderSidebarSlot";
import { LeaderSupervisoryBar } from "./LeaderSupervisoryBar";
import { NavigatorWorkbenchDrawer } from "./NavigatorWorkbenchDrawer";
import {
  DEFAULT_IM_DELEGATION_POLICY,
  type CrewRunRecord,
  type CrewSlotBudgetView,
  type LeaderListItem,
  type LeaderOverview,
  type NavigatorCatalogResponse,
  type NavigatorHomeSnapshot,
  type NavigatorInquiryRecord,
  type NavigatorItemRecord,
  type NavigatorPatrolRecord,
  type NavigatorPatrolRunRecord,
  type SquadRecord,
} from "./leaderTypes";

vi.mock("../../environments/primary/desktopAuth", () => ({
  readDesktopPrimaryBearerToken: async () => "test-bearer",
}));

vi.mock("../../state/environments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/environments")>();
  return {
    ...actual,
    usePrimaryEnvironmentId: () => "local" as EnvironmentId,
  };
});

vi.mock("../../state/entities", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/entities")>();
  return {
    ...actual,
    useProjects: () => [],
    useQuietThreadShells: () => [],
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function stubDesktopBridge() {
  vi.stubGlobal("desktopBridge", {
    xtwork: true,
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBootstraps: () => [],
  });
}

const sampleCatalog: NavigatorCatalogResponse = {
  templates: [
    {
      id: "ci_triage",
      name: "CI 失败排查",
      nameEn: "CI Failure Triage",
      tagline: "只读定位失败构建",
      taglineEn: "Read-only CI diagnosis",
      description: "定期检查 CI 健康。",
      descriptionEn: "Watch CI health.",
      avatar: "bot:v1:beacon:#dc2626",
      defaultCapabilityTier: "propose",
      recommendedPluginTools: ["todo__list"],
      soulMarkdown: "# CI Triage SOUL\nCheck failing workflows first.",
      soulMarkdownEn: "# CI Triage SOUL\nCheck failing workflows first.",
      crewGuidelinesMarkdown: "# Crew\nIsolate checks.",
      crewGuidelinesMarkdownEn: "# Crew\nIsolate checks.",
      defaultPatrols: [
        { name: "CI 检查", nameEn: "CI Check", kind: "pr_ci_watch", intervalMinutes: 30 },
      ],
    },
    {
      id: "doc_maintainer",
      name: "文档维护者",
      nameEn: "Doc Maintainer",
      tagline: "维护 /docs 同步",
      taglineEn: "Keep docs synced",
      description: "保持文档一致。",
      descriptionEn: "Keep docs aligned.",
      avatar: "bot:v1:prism:#2563eb",
      defaultCapabilityTier: "propose",
      recommendedPluginTools: ["obsidian__read"],
      soulMarkdown: "# Doc Maintainer SOUL",
      soulMarkdownEn: "# Doc Maintainer SOUL",
      crewGuidelinesMarkdown: "# Crew",
      crewGuidelinesMarkdownEn: "# Crew",
      defaultPatrols: [],
    },
  ],
  pluginTools: [
    {
      pluginId: "todo",
      pluginName: "Todo",
      name: "todo__list",
      title: "List todos",
      description: "List todos",
      readOnly: true,
      confirm: false,
    },
    {
      pluginId: "obsidian",
      pluginName: "Obsidian",
      name: "obsidian__write",
      title: "Write note",
      description: "Write note",
      readOnly: false,
      confirm: true,
    },
  ],
};

it("supports scenario template quick-create with patrol opt-out/opt-in in LeaderSidebarSlot", async () => {
  stubDesktopBridge();
  const createdPayloads: Array<Record<string, unknown>> = [];
  const defaultLeader: LeaderListItem = {
    leader: {
      id: "leader-default",
      name: "小瞳",
      avatar: "瞳",
      role: "",
      status: "active",
      pinnedThreadId: "xtwork-leader-leader-default-main",
      awarenessScope: { kind: "all_local", projectIds: [] },
      dispatchProjectIds: [],
      capabilityTier: "scoped_dispatch",
      pluginToolPolicy: { mode: "inherit" },
      ownerDmDesktopGrants: [],
      imPolicy: DEFAULT_IM_DELEGATION_POLICY,
      createdAt: 1,
      updatedAt: 1,
    },
    bindings: [],
    connections: [],
    needsYouCount: 0,
    runningCount: 0,
    pendingApprovalCount: 0,
    pausedPendingCount: 0,
  };
  let leadersList = [defaultLeader];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
      const json = (data: unknown) =>
        new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
      if (url.endsWith("/api/xtwork/im/navigator/catalog")) {
        return json(sampleCatalog);
      }
      if (url.endsWith("/api/xtwork/im/leaders") && init?.method === "POST") {
        createdPayloads.push(body ?? {});
        leadersList = [
          ...leadersList,
          {
            ...defaultLeader,
            leader: {
              ...defaultLeader.leader,
              id: "leader-ci-1",
              name: String(body?.name ?? "CI 哨兵"),
              pinnedThreadId: "xtwork-leader-leader-ci-1-t1",
              templateId: "ci_triage",
            },
          },
        ];
        return json({ leader: leadersList[1]!.leader, patrols: [] });
      }
      if (url.endsWith("/api/xtwork/im/leaders")) {
        return json({ leaders: leadersList });
      }
      if (url.endsWith("/open-thread")) {
        return json({ threadId: "xtwork-leader-leader-ci-1-t1" });
      }
      return json({});
    }),
  );

  await page.viewport(1280, 800);
  await using _screen = await render(<LeaderSidebarSlot onOpenThread={() => {}} />, { router: "/" });
  await expect.element(page.getByTestId("leader-create-trigger")).toBeVisible();
  await page.getByTestId("leader-create-trigger").click();
  await expect.element(page.getByTestId("leader-create-scenario-ci_triage")).toBeVisible();
  await page.getByTestId("leader-create-scenario-ci_triage").click();
  await expect.element(page.getByTestId("leader-create-enable-patrols")).toBeVisible();
  await page.getByTestId("leader-create-name").fill("CI 哨兵");
  await page.getByRole("button", { name: "创建", exact: true }).click();

  await vi.waitFor(() => {
    expect(createdPayloads).toHaveLength(1);
    expect(createdPayloads[0]).toMatchObject({
      name: "CI 哨兵",
      templateId: "ci_triage",
      capabilityTier: "propose",
      enableDefaultPatrols: true,
    });
  });
});

it("handles 5 structured Needs You cards, 3-tab Workbench (Items, Crew & Patrols, Home), Manage tier/plugin grants, and 409 archive block at 760x500", async () => {
  stubDesktopBridge();
  const threadId = "xtwork-leader-leader-eng-slice2";
  const calls: Array<{ path: string; body?: Record<string, unknown> }> = [];

  let inquiries: NavigatorInquiryRecord[] = [
    {
      id: "inq-ask-1",
      leaderId: "leader-eng",
      threadId,
      runId: "r-1",
      kind: "ask",
      status: "pending",
      title: "发布策略",
      summary: "请选择灰度比例",
      payload: {
        question: "使用哪种灰度方式？",
        options: [
          { id: "canary", label: "Canary 10%", recommended: true },
          { id: "full", label: "全量发布" },
        ],
        multiSelect: false,
        allowCustomText: true,
      },
      payloadHash: "hash-ask-1",
      result: null,
      idempotencyKey: null,
      itemId: null,
      createdAt: 1000,
      updatedAt: 1000,
      decidedAt: null,
    },
    {
      id: "inq-peer-1",
      leaderId: "leader-eng",
      threadId,
      runId: "r-2",
      kind: "peer_create",
      status: "pending",
      title: "建员提案：QA",
      summary: "建议新增测试领航员",
      payload: {
        name: "QA 助手",
        role: "跑回归测试",
        awarenessScope: { kind: "projects", projectIds: ["proj-1"] },
        dispatchProjectIds: [],
        capabilityTier: "propose",
      },
      payloadHash: "hash-peer-1",
      result: null,
      idempotencyKey: "peer_create:r-2",
      itemId: null,
      createdAt: 1001,
      updatedAt: 1001,
      decidedAt: null,
    },
    {
      id: "inq-crew-1",
      leaderId: "leader-eng",
      threadId,
      runId: "r-3",
      kind: "crew_dispatch",
      status: "pending",
      title: "派单审批：修复单测",
      summary: "Core App",
      payload: {
        crewId: "crew-pending-1",
        projectId: "proj-1",
        projectTitle: "Core App",
        title: "修复单测",
        prompt: "运行 vitest 并定位失败原因",
      },
      payloadHash: "hash-crew-1",
      result: null,
      idempotencyKey: "crew_dispatch:crew-pending-1",
      itemId: null,
      createdAt: 1002,
      updatedAt: 1002,
      decidedAt: null,
    },
    {
      id: "inq-mem-1",
      leaderId: "leader-eng",
      threadId,
      runId: "r-4",
      kind: "memory_guard",
      status: "pending",
      title: "记忆大删减确认：private/MEMORY.md",
      summary: "缩减 65%",
      payload: {
        scope: "private",
        relativePath: "private/MEMORY.md",
        previousSha256: "sha-prev",
        nextSha256: "sha-next",
        proposedText: "# Tiny",
        shrinkRatio: 0.65,
        previousChars: 400,
        nextChars: 140,
        previousHeadings: 5,
        nextHeadings: 1,
        diffPreview: "- Old headings",
      },
      payloadHash: "hash-mem-1",
      result: null,
      idempotencyKey: null,
      itemId: null,
      createdAt: 1003,
      updatedAt: 1003,
      decidedAt: null,
    },
  ];

  let itemsList: NavigatorItemRecord[] = [
    {
      id: "item-1",
      leaderId: "leader-eng",
      title: "补全文档",
      description: "",
      doneMeans: "check-docs 通过",
      status: "open",
      priority: "normal",
      version: 1,
      othersLastEventId: 0,
      latestEventSeq: 1,
      owedMailCount: 0,
      snoozedUntil: null,
      cancelledBy: null,
      sourceOrigin: "desktop_user",
      createdAt: 1000,
      updatedAt: 1000,
      closedAt: null,
      links: [],
    },
  ];

  let crewsList: CrewRunRecord[] = [
    {
      crewId: "crew-running-1",
      threadId: "xtwork-crew-running-1",
      leaderId: "leader-eng",
      itemId: "item-1",
      projectId: "proj-1",
      parentThreadId: threadId,
      parentRunId: null,
      clientRequestId: "cr-1",
      title: "跑全量类型检查",
      prompt: "run typecheck",
      state: "running",
      approvalGrant: "whitelist",
      leaseEpoch: 1,
      leaseExpiresAt: null,
      autoCodingUsed: 0,
      terminalOutcome: null,
      digestState: "none",
      digestDueAt: null,
      lastError: null,
      createdAt: 1000,
      updatedAt: 1000,
    },
  ];

  let patrolsList: NavigatorPatrolRecord[] = [
    {
      id: "patrol-1",
      leaderId: "leader-eng",
      name: "仓库健康巡检",
      kind: "git_repo_health",
      enabled: true,
      intervalMinutes: 30,
      projectIds: ["proj-1"],
      config: {},
      lastRunAt: 1000,
      nextRunAt: 2000,
      lastFingerprint: "fp-1",
      lastStatus: "silent_clean",
      lastSummary: "仓库干净",
      createdAt: 1000,
      updatedAt: 1000,
    },
  ];

  let homeState: NavigatorHomeSnapshot = {
    leaderId: "leader-eng",
    rootDir: "/tmp/leaders/leader-eng",
    navigatorManifest: "# NAVIGATOR\n- id: leader-eng\n- capability_tier: propose",
    soul: "# SOUL\nInitial soul",
    soulSha256: "soul-sha",
    crew: "# CREW\nOnly dispatch isolated work.",
    crewSha256: "crew-sha",
    privateMemory: "# MEMORY\nRetain benchmarks.",
    privateMemorySha256: "mem-sha-1",
    privateNotes: [],
    groupScopes: [],
    skills: [],
  };

  let tokensAvoidedTotal = 3;
  const crewBudget: CrewSlotBudgetView = {
    activeGlobal: 1,
    maxGlobal: 2,
    maxPerProject: 1,
    activeByProject: { "proj-1": 1 },
    activeCrewIds: ["crew-running-1"],
    queuedCount: 0,
  };

  const leaderRecord: LeaderOverview["leader"] = {
    id: "leader-eng",
    name: "研发领航员",
    avatar: "研",
    role: "技术搭档",
    status: "active",
    pinnedThreadId: threadId,
    awarenessScope: { kind: "projects", projectIds: ["proj-1"] },
    dispatchProjectIds: [],
    capabilityTier: "propose",
    pluginToolPolicy: { mode: "inherit" },
    ownerDmDesktopGrants: [],
    imPolicy: DEFAULT_IM_DELEGATION_POLICY,
    createdAt: 1,
    updatedAt: 1,
  };

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const fullUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const urlObj = new URL(fullUrl, "http://localhost");
      const path = urlObj.pathname.replace(/^\/api\/xtwork\/im\//, "");
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
      if (init?.method === "POST") calls.push({ path, body });
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

      if (path === "navigator/catalog") return json(sampleCatalog);
      if (path === "leaders") {
        return json({
          leaders: [
            {
              leader: leaderRecord,
              bindings: [],
              connections: [],
              needsYouCount: inquiries.length,
              runningCount: 0,
              pendingApprovalCount: 0,
              pausedPendingCount: 0,
              pendingInquiryCount: inquiries.length,
              crewBudget,
            },
          ],
        });
      }
      if (path === "leaders/leader-eng/overview") {
        return json({
          leader: leaderRecord,
          bindings: [],
          connections: [],
          pausedPending: [],
          needsYou: {
            snapshotSequence: 1,
            needsYouCount: inquiries.length,
            runningCount: 0,
            completedCount: 0,
            failedCount: 0,
            pendingApprovalCount: 0,
            threads: [],
          },
          approvals: [],
          pluginApprovals: [],
          inquiries,
          crewBudget,
          patrolsSummary: { totalCount: 1, enabledCount: 1, lastOutcome: "silent_clean", tokensAvoidedTotal },
        });
      }
      if (path.startsWith("leaders/leader-eng/inquiries/") && path.endsWith("/decide")) {
        const inqId = path.split("/")[3]!;
        inquiries = inquiries.filter((i) => i.id !== inqId);
        return json({ inquiry: { id: inqId, status: body?.decision } });
      }
      if (path.startsWith("leaders/leader-eng/items") && !init?.method) {
        if (path === "leaders/leader-eng/items/item-1") {
          return json({
            item: itemsList[0],
            events: [
              {
                seq: 1,
                eventId: "e-1",
                itemId: "item-1",
                leaderId: "leader-eng",
                action: "created",
                actorKind: "owner",
                actorRunId: null,
                payload: {},
                mail: "none",
                createdAt: 1000,
              },
            ],
          });
        }
        return json({
          items: itemsList,
          summary: {
            openCount: itemsList.filter((i) => i.status === "open").length,
            inProgressCount: 0,
            waitingUserCount: 0,
            snoozedCount: itemsList.filter((i) => i.status === "snoozed").length,
            doneCount: itemsList.filter((i) => i.status === "done").length,
            cancelledCount: 0,
            owedMailCount: 0,
          },
        });
      }
      if (path === "leaders/leader-eng/items" && init?.method === "POST") {
        const created: NavigatorItemRecord = {
          id: "item-2",
          leaderId: "leader-eng",
          title: String(body?.title ?? ""),
          description: "",
          doneMeans: String(body?.doneMeans ?? ""),
          status: "open",
          priority: "normal",
          version: 1,
          othersLastEventId: 0,
          latestEventSeq: 1,
          owedMailCount: 0,
          snoozedUntil: null,
          cancelledBy: null,
          sourceOrigin: "desktop_user",
          createdAt: 2000,
          updatedAt: 2000,
          closedAt: null,
          links: [],
        };
        itemsList = [created, ...itemsList];
        return json({ item: created });
      }
      if (path === "leaders/leader-eng/items/item-1/update") {
        itemsList = itemsList.map((i) =>
          i.id === "item-1" ? { ...i, status: "done", version: i.version + 1 } : i,
        );
        return json({ item: itemsList[0] });
      }
      if (path === "leaders/leader-eng/items/item-2/snooze") {
        itemsList = itemsList.map((i) =>
          i.id === "item-2" ? { ...i, status: "snoozed", version: i.version + 1 } : i,
        );
        return json({ item: itemsList[0] });
      }
      if (path === "leaders/leader-eng/crews") {
        return json({ crews: crewsList, budget: crewBudget });
      }
      if (path === "leaders/leader-eng/crews/crew-running-1/cancel") {
        crewsList = crewsList.map((c) => (c.crewId === "crew-running-1" ? { ...c, state: "cancelled" } : c));
        return json({ crew: crewsList[0] });
      }
      if (path === "leaders/leader-eng/patrols") {
        return json({
          patrols: patrolsList,
          runsByPatrolId: {},
          summary: { totalCount: 1, enabledCount: 1, lastOutcome: "silent_clean", tokensAvoidedTotal },
        });
      }
      if (path === "leaders/leader-eng/patrols/patrol-1/run") {
        tokensAvoidedTotal += 1;
        const run: NavigatorPatrolRunRecord = {
          runId: "prun-now",
          patrolId: "patrol-1",
          leaderId: "leader-eng",
          startedAt: 3000,
          finishedAt: 3001,
          outcome: "silent_clean",
          tokensAvoided: 1,
          fingerprint: "fp-1",
          summary: "仓库干净（0 唤醒）",
          itemId: null,
        };
        return json({ run, patrol: patrolsList[0] });
      }
      if (path === "leaders/leader-eng/home") {
        return json({ home: homeState });
      }
      if (path === "leaders/leader-eng/home/write") {
        if (body?.kind === "soul") {
          homeState = { ...homeState, soul: String(body.content ?? "") };
        }
        if (body?.kind === "memory") {
          homeState = { ...homeState, privateMemory: String(body.content ?? "") };
        }
        return json({ status: "written", sha256: "new-sha" });
      }
      if (path === "leaders/leader-eng/update") {
        return json({
          leader: {
            ...leaderRecord,
            ...(body ?? {}),
          },
        });
      }
      if (path === "leaders/leader-eng/archive") {
        return json({ error: "该领航员仍有 1 个运行中 Crew 工单，请等待或手动取消后再归档。" }, 409);
      }
      return json({});
    }),
  );

  await page.viewport(760, 500);
  await using _screen = await render(
    <LeaderSupervisoryBar
      threadId={threadId}
      environmentId={EnvironmentId.make("local")}
      availableProjects={[{ id: "proj-1", title: "Core App" }]}
    />,
    { router: "/" },
  );

  await expect.element(page.getByRole("button", { name: "Needs You (4)" })).toBeVisible();
  await page.getByRole("button", { name: "Needs You (4)" }).click();
  await expect.element(page.getByTestId("navigator-needs-you-inquiries")).toBeVisible();

  await page.getByTestId("navigator-ask-custom-inq-ask-1").fill("Use 10% first");
  await page.getByTestId("navigator-inquiry-accept-inq-ask-1").click();
  await vi.waitFor(() => {
    expect(calls.some((c) => c.path.includes("inq-ask-1/decide") && c.body?.expectedPayloadHash === "hash-ask-1")).toBe(true);
  });

  await page.getByTestId("navigator-peer-name-inq-peer-1").fill("QA Lead");
  await page.getByTestId("navigator-peer-tier-inq-peer-1").selectOptions("scoped_dispatch");
  await page.getByTestId("navigator-inquiry-accept-inq-peer-1").click();
  await vi.waitFor(() => {
    expect(
      calls.some(
        (c) =>
          c.path.includes("inq-peer-1/decide") &&
          (c.body?.edits as { name?: string })?.name === "QA Lead",
      ),
    ).toBe(true);
  });

  await page.getByTestId("navigator-crew-whitelist-inq-crew-1").click();
  await page.getByTestId("navigator-inquiry-accept-inq-crew-1").click();
  await vi.waitFor(() => {
    expect(
      calls.some(
        (c) =>
          c.path.includes("inq-crew-1/decide") &&
          (c.body?.result as { addProjectToWhitelist?: boolean })?.addProjectToWhitelist === true,
      ),
    ).toBe(true);
  });

  await page.getByTestId("navigator-inquiry-reject-inq-mem-1").click();
  await vi.waitFor(() => {
    expect(
      calls.some((c) => c.path.includes("inq-mem-1/decide") && c.body?.decision === "rejected"),
    ).toBe(true);
  });

  await page.getByTestId("leader-workbench-button").click();
  await expect.element(page.getByTestId("navigator-workbench-drawer")).toBeVisible();
  await expect.element(page.getByTestId("workbench-item-item-1")).toBeVisible();

  await page.getByTestId("workbench-item-done-item-1").click();
  await vi.waitFor(() => {
    expect(calls.some((c) => c.path === "leaders/leader-eng/items/item-1/update" && c.body?.expectedVersion === 1)).toBe(true);
  });

  await page.getByTestId("workbench-item-title-input").fill("跟进发布检查");
  await page.getByTestId("workbench-item-done-means-input").fill("CI 全部绿色");
  await page.getByTestId("workbench-item-create-btn").click();
  await expect.element(page.getByTestId("workbench-item-item-2")).toBeVisible();

  await page.getByTestId("workbench-tab-crew-patrols").click();
  await expect.element(page.getByTestId("workbench-crew-budget")).toMatchTextContent(/1\/2/);
  await page.getByTestId("workbench-patrol-run-patrol-1").click();
  await vi.waitFor(() => {
    expect(calls.some((c) => c.path === "leaders/leader-eng/patrols/patrol-1/run")).toBe(true);
  });

  await page.getByTestId("workbench-tab-home").click();
  await expect.element(page.getByTestId("workbench-home-manifest")).toMatchTextContent(/capability_tier: propose/);
  await page.getByTestId("workbench-home-soul-input").fill("# Updated SOUL");
  await page.getByTestId("workbench-home-save-soul").click();
  await vi.waitFor(() => {
    expect(calls.some((c) => c.path === "leaders/leader-eng/home/write" && c.body?.kind === "soul")).toBe(true);
  });

  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByTestId("navigator-workbench-drawer")).not.toBeInTheDocument();

  await page.getByRole("button", { name: "管理", exact: true }).click();
  await expect.element(page.getByTestId("leader-capability-section")).toBeVisible();
  await page.getByTestId("manage-capability-tier").selectOptions("scoped_dispatch");
  await page.getByTestId("manage-dispatch-project-proj-1").click();
  await page.getByTestId("manage-plugin-policy-mode").selectOptions("allowlist");
  await page.getByTestId("manage-plugin-tool-todo__list").click();
  await page.getByRole("button", { name: "保存设置", exact: true }).click();

  await vi.waitFor(() => {
    expect(
      calls.some(
        (c) =>
          c.path === "leaders/leader-eng/update" &&
          c.body?.capabilityTier === "scoped_dispatch" &&
          Array.isArray(c.body?.dispatchProjectIds) &&
          c.body?.dispatchProjectIds.includes("proj-1") &&
          (c.body?.pluginToolPolicy as { mode?: string; tools?: string[] })?.mode === "allowlist" &&
          Array.isArray((c.body?.pluginToolPolicy as { mode?: string; tools?: string[] })?.tools) &&
          (c.body?.pluginToolPolicy as { mode?: string; tools?: string[] }).tools!.includes("todo__list"),
      ),
    ).toBe(true);
  });

  await page.getByRole("button", { name: "管理", exact: true }).click();
  await page.getByTestId("leader-archive-button").click();
  await page.getByTestId("leader-archive-confirm").click();
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("运行中 Crew 工单");
  });
});

it("handles squad_handoff escalation card in Needs You and full Squads Workbench tab flows", async () => {
  stubDesktopBridge();
  const threadId = "xtwork-leader-leader-eng-sq01";
  const calls: Array<{ path: string; body?: Record<string, unknown> }> = [];
  const engLeader: LeaderOverview["leader"] = {
    id: "leader-eng",
    name: "研发领航员",
    avatar: "研",
    role: "技术搭档",
    status: "active",
    pinnedThreadId: threadId,
    awarenessScope: { kind: "projects", projectIds: ["proj-1"] },
    dispatchProjectIds: ["proj-1"],
    capabilityTier: "propose",
    pluginToolPolicy: { mode: "inherit" },
    ownerDmDesktopGrants: [],
    imPolicy: DEFAULT_IM_DELEGATION_POLICY,
    createdAt: 1,
    updatedAt: 1,
  };
  const secLeader: LeaderOverview["leader"] = {
    id: "leader-sec",
    name: "安全审查员",
    avatar: "安",
    role: "安全审校",
    status: "active",
    pinnedThreadId: "xtwork-leader-leader-sec-0001",
    awarenessScope: { kind: "all_local", projectIds: [] },
    dispatchProjectIds: ["proj-1", "proj-2"],
    capabilityTier: "full_crew",
    pluginToolPolicy: { mode: "inherit" },
    ownerDmDesktopGrants: [],
    imPolicy: DEFAULT_IM_DELEGATION_POLICY,
    createdAt: 1,
    updatedAt: 1,
  };
  let inquiriesList: NavigatorInquiryRecord[] = [
    {
      id: "inq-sq-1",
      leaderId: "leader-eng",
      threadId,
      runId: null,
      kind: "squad_handoff",
      status: "pending",
      title: "Squad 跨权交接确认 · 安全审查员",
      summary: "研发领航员 -> 安全审查员",
      payload: {
        handoffId: "sqh-pending-1",
        squadId: "squad-initial",
        squadName: "上线护航 Squad",
        fromLeaderId: "leader-eng",
        fromLeaderName: "研发领航员",
        toLeaderId: "leader-sec",
        toLeaderName: "安全审查员",
        title: "审批高危发布检查",
        message: "需要全权限安全检查 proj-2",
        requestedAction: "dispatch",
        projectId: "proj-2",
        projectTitle: "Security Repo",
        hopCount: 1,
        escalationReasons: ["capability_tier_upgrade", "cross_project_dispatch_gap"],
      },
      payloadHash: "hash-sq-1",
      result: null,
      idempotencyKey: null,
      itemId: null,
      createdAt: 1000,
      updatedAt: 1000,
      decidedAt: null,
    },
  ];
  let squadsList: SquadRecord[] = [
    {
      id: "squad-initial",
      name: "上线护航 Squad",
      description: "",
      topology: "hub_only",
      hubLeaderId: "leader-eng",
      maxHops: 1,
      sequence: 1,
      frozenItems: [],
      status: "active",
      createdAt: 1000,
      updatedAt: 1000,
      members: [
        {
          squadId: "squad-initial",
          leaderId: "leader-eng",
          roleLabel: "hub",
          status: "active",
          stoppedThroughSequence: 0,
          frozenItems: [],
          joinedAt: 1000,
          updatedAt: 1000,
        },
        {
          squadId: "squad-initial",
          leaderId: "leader-sec",
          roleLabel: "reviewer",
          status: "active",
          stoppedThroughSequence: 0,
          frozenItems: [],
          joinedAt: 1000,
          updatedAt: 1000,
        },
      ],
      handoffs: [],
    },
  ];
  const sharedBudget: CrewSlotBudgetView = {
    activeGlobal: 2,
    maxGlobal: 2,
    maxPerProject: 1,
    activeByProject: { "proj-1": 1 },
    activeCrewIds: ["crew-1"],
    queuedCount: 0,
  };

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const fullUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const urlObj = new URL(fullUrl, "http://localhost");
      const path = urlObj.pathname.replace(/^\/api\/xtwork\/im\//, "");
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
      if (init?.method === "POST") calls.push({ path, body });
      const json = (data: unknown) =>
        new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });

      if (path === "navigator/catalog") return json(sampleCatalog);
      if (path === "leaders") {
        return json({
          leaders: [
            {
              leader: engLeader,
              bindings: [],
              connections: [],
              needsYouCount: inquiriesList.length,
              runningCount: 0,
              pendingApprovalCount: 0,
              pausedPendingCount: 0,
              pendingInquiryCount: inquiriesList.length,
              crewBudget: sharedBudget,
            },
            {
              leader: secLeader,
              bindings: [],
              connections: [],
              needsYouCount: 0,
              runningCount: 0,
              pendingApprovalCount: 0,
              pausedPendingCount: 0,
              pendingInquiryCount: 0,
              crewBudget: sharedBudget,
            },
          ],
        });
      }
      if (path === "leaders/leader-eng/overview") {
        return json({
          leader: engLeader,
          bindings: [],
          connections: [],
          pausedPending: [],
          needsYou: {
            snapshotSequence: 1,
            needsYouCount: inquiriesList.length,
            runningCount: 0,
            completedCount: 0,
            failedCount: 0,
            pendingApprovalCount: 0,
            threads: [],
          },
          approvals: [],
          pluginApprovals: [],
          inquiries: inquiriesList,
          crewBudget: sharedBudget,
          patrolsSummary: { totalCount: 0, enabledCount: 0, lastOutcome: null, tokensAvoidedTotal: 0 },
        });
      }
      if (path === "leaders/leader-eng/inquiries/inq-sq-1/decide") {
        inquiriesList = [];
        return json({ inquiry: { id: "inq-sq-1", status: "accepted" } });
      }
      if (path === "leaders/leader-eng/items") {
        return json({ items: [], summary: { openCount: 0, inProgressCount: 0, waitingUserCount: 0, snoozedCount: 0, doneCount: 0, cancelledCount: 0, owedMailCount: 0 } });
      }
      if (path === "leaders/leader-eng/crews") {
        return json({ crews: [], budget: sharedBudget });
      }
      if (path === "leaders/leader-eng/patrols") {
        return json({ patrols: [], runsByPatrolId: {}, summary: { totalCount: 0, enabledCount: 0, lastOutcome: null, tokensAvoidedTotal: 0 } });
      }
      if (path === "leaders/leader-eng/home") {
        return json({
          home: {
            leaderId: "leader-eng",
            rootDir: "/tmp/leaders/leader-eng",
            navigatorManifest: "# NAV",
            soul: "# SOUL",
            soulSha256: "s1",
            crew: "# CREW",
            crewSha256: "c1",
            privateMemory: "# MEM",
            privateMemorySha256: "m1",
            privateNotes: [],
            groupScopes: [],
            skills: [],
          },
        });
      }
      if (path === "squads" && !init?.method) {
        return json({ squads: squadsList, budget: sharedBudget });
      }
      if (path === "squads" && init?.method === "POST") {
        const created: SquadRecord = {
          id: "squad-new-2",
          name: String(body?.name ?? "Squad 2"),
          description: "",
          topology: body?.topology === "bounded_handoff" ? "bounded_handoff" : "hub_only",
          hubLeaderId: "leader-eng",
          maxHops: 1,
          sequence: 0,
          frozenItems: [],
          status: "active",
          createdAt: 2000,
          updatedAt: 2000,
          members: [
            {
              squadId: "squad-new-2",
              leaderId: "leader-eng",
              roleLabel: "",
              status: "active",
              stoppedThroughSequence: 0,
              frozenItems: [],
              joinedAt: 2000,
              updatedAt: 2000,
            },
          ],
          handoffs: [],
        };
        squadsList = [created, ...squadsList];
        return json({ squad: created });
      }
      if (path === "squads/squad-initial/update") {
        squadsList = squadsList.map((sq) =>
          sq.id === "squad-initial" ? { ...sq, topology: "bounded_handoff" } : sq,
        );
        return json({ squad: squadsList.find((sq) => sq.id === "squad-initial") });
      }
      if (path === "squads/squad-initial/freeze-item") {
        const itemId = String(body?.itemId ?? "");
        squadsList = squadsList.map((sq) =>
          sq.id === "squad-initial" ? { ...sq, frozenItems: [itemId], sequence: sq.sequence + 1 } : sq,
        );
        return json({ squad: squadsList.find((sq) => sq.id === "squad-initial") });
      }
      if (path === "squads/squad-initial/members/leader-sec/stop") {
        squadsList = squadsList.map((sq) =>
          sq.id === "squad-initial"
            ? {
                ...sq,
                sequence: sq.sequence + 1,
                members: sq.members.map((m) =>
                  m.leaderId === "leader-sec"
                    ? { ...m, status: "stopped", stoppedThroughSequence: sq.sequence + 1 }
                    : m,
                ),
              }
            : sq,
        );
        return json({ squad: squadsList.find((sq) => sq.id === "squad-initial") });
      }
      if (path === "squads/squad-initial/handoffs") {
        return json({ status: "pending_approval" });
      }
      return json({});
    }),
  );

  await page.viewport(760, 520);
  await using _screen = await render(
    <LeaderSupervisoryBar
      threadId={threadId}
      environmentId={EnvironmentId.make("local")}
      availableProjects={[{ id: "proj-1", title: "Core App" }]}
    />,
    { router: "/" },
  );

  await expect.element(page.getByRole("button", { name: "Needs You (1)" })).toBeVisible();
  await page.getByRole("button", { name: "Needs You (1)" }).click();
  await expect.element(page.getByTestId("navigator-inquiry-card-inq-sq-1")).toMatchTextContent(/capability_tier_upgrade/);
  await page.getByTestId("navigator-inquiry-accept-inq-sq-1").click();
  await vi.waitFor(() => {
    expect(calls.some((c) => c.path === "leaders/leader-eng/inquiries/inq-sq-1/decide" && c.body?.expectedPayloadHash === "hash-sq-1")).toBe(true);
  });

  await page.getByTestId("leader-workbench-button").click();
  await page.getByTestId("workbench-tab-squads").click();
  await expect.element(page.getByTestId("workbench-squad-budget")).toMatchTextContent(/2\/2/);

  await page.getByTestId("workbench-squad-name-input").fill("应急协同 Squad");
  await page.getByTestId("workbench-squad-member-checkbox-leader-sec").click();
  await page.getByTestId("workbench-squad-create-btn").click();
  await expect.element(page.getByTestId("workbench-squad-squad-new-2")).toBeVisible();

  await page.getByTestId("workbench-squad-toggle-topology-squad-initial").click();
  await vi.waitFor(() => {
    expect(calls.some((c) => c.path === "squads/squad-initial/update" && c.body?.topology === "bounded_handoff")).toBe(true);
  });

  await page.getByTestId("workbench-squad-freeze-input-squad-initial").fill("item-lock-9");
  await page.getByTestId("workbench-squad-freeze-btn-squad-initial").click();
  await expect.element(page.getByTestId("workbench-squad-unfreeze-squad-initial-item-lock-9")).toBeVisible();

  await page.getByTestId("workbench-squad-handoff-title-squad-initial").fill("复查安全边界");
  await page.getByTestId("workbench-squad-handoff-msg-squad-initial").fill("检查 proj-2 权限");
  await page.getByTestId("workbench-squad-handoff-send-squad-initial").click();
  await vi.waitFor(() => {
    expect(calls.some((c) => c.path === "squads/squad-initial/handoffs" && c.body?.toLeaderId === "leader-sec")).toBe(true);
  });

  await page.getByTestId("workbench-squad-stop-squad-initial-leader-sec").click();
  await expect.element(page.getByTestId("workbench-squad-resume-squad-initial-leader-sec")).toBeVisible();
});

it("displays peer_create permissions, acknowledges owed mail events, preserves Home dirty drafts + 409 memory guard notice, and passes projectId + error on Squad handoff", async () => {
  stubDesktopBridge();
  const threadId = "xtwork-leader-leader-eng-reg1";
  const calls: Array<{ path: string; body?: Record<string, unknown> }> = [];
  const engLeader: LeaderOverview["leader"] = {
    id: "leader-eng",
    name: "研发领航员",
    avatar: "研",
    role: "技术搭档",
    status: "active",
    pinnedThreadId: threadId,
    awarenessScope: { kind: "projects", projectIds: ["proj-1"] },
    dispatchProjectIds: ["proj-1"],
    capabilityTier: "propose",
    pluginToolPolicy: { mode: "inherit" },
    ownerDmDesktopGrants: [],
    imPolicy: DEFAULT_IM_DELEGATION_POLICY,
    createdAt: 1,
    updatedAt: 1,
  };
  const secLeader: LeaderOverview["leader"] = {
    id: "leader-sec",
    name: "安全审查员",
    avatar: "安",
    role: "安全审校",
    status: "active",
    pinnedThreadId: "xtwork-leader-leader-sec-0001",
    awarenessScope: { kind: "projects", projectIds: ["proj-1"] },
    dispatchProjectIds: ["proj-1"],
    capabilityTier: "propose",
    pluginToolPolicy: { mode: "inherit" },
    ownerDmDesktopGrants: [],
    imPolicy: DEFAULT_IM_DELEGATION_POLICY,
    createdAt: 1,
    updatedAt: 1,
  };
  const inquiriesList: NavigatorInquiryRecord[] = [
    {
      id: "inq-peer-perm-1",
      leaderId: "leader-eng",
      threadId,
      runId: "run-peer-1",
      kind: "peer_create",
      status: "pending",
      title: "新建同级领航员 · 发布助手",
      summary: "分担发布与变更核对",
      payload: {
        name: "发布助手",
        role: "发布协同",
        awarenessScope: { kind: "projects", projectIds: ["proj-1"] },
        dispatchProjectIds: ["proj-1"],
        capabilityTier: "scoped_dispatch",
        pluginToolPolicy: { mode: "allowlist", tools: ["todo__list"] },
      },
      payloadHash: "hash-peer-perm-1",
      result: null,
      idempotencyKey: null,
      itemId: null,
      createdAt: 1000,
      updatedAt: 1000,
      decidedAt: null,
    },
  ];
  let owedEvents: Array<{
    id: string;
    seq: number;
    eventId: string;
    itemId: string;
    leaderId: string;
    action: string;
    actorKind: "auto";
    actorRunId: null;
    payload: { summary: string };
    mail: "owed" | "sent";
    createdAt: number;
  }> = [
    {
      id: "evt-owed-1",
      seq: 1,
      eventId: "evt-owed-1",
      itemId: "item-1",
      leaderId: "leader-eng",
      action: "flagged",
      actorKind: "auto",
      actorRunId: null,
      payload: { summary: "发现待确认 CI 变更" },
      mail: "owed",
      createdAt: 1000,
    },
  ];
  let homeFetches = 0;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const fullUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const urlObj = new URL(fullUrl, "http://localhost");
      const path = urlObj.pathname.replace(/^\/api\/xtwork\/im\//, "");
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
      if (init?.method === "POST") calls.push({ path, body });
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

      if (path === "navigator/catalog") return json(sampleCatalog);
      if (path === "leaders") {
        return json({
          leaders: [
            {
              leader: engLeader,
              bindings: [],
              connections: [],
              needsYouCount: inquiriesList.length,
              runningCount: 0,
              pendingApprovalCount: 0,
              pausedPendingCount: 0,
              pendingInquiryCount: inquiriesList.length,
            },
            {
              leader: secLeader,
              bindings: [],
              connections: [],
              needsYouCount: 0,
              runningCount: 0,
              pendingApprovalCount: 0,
              pausedPendingCount: 0,
              pendingInquiryCount: 0,
            },
          ],
        });
      }
      if (path === "leaders/leader-eng/overview") {
        return json({
          leader: engLeader,
          bindings: [],
          connections: [],
          pausedPending: [],
          needsYou: {
            snapshotSequence: 1,
            needsYouCount: inquiriesList.length,
            runningCount: 0,
            completedCount: 0,
            failedCount: 0,
            pendingApprovalCount: 0,
            threads: [],
          },
          approvals: [],
          pluginApprovals: [],
          inquiries: inquiriesList,
          crewBudget: {
            activeGlobal: 0,
            maxGlobal: 2,
            maxPerProject: 1,
            activeByProject: {},
            activeCrewIds: [],
            queuedCount: 0,
          },
          patrolsSummary: { totalCount: 0, enabledCount: 0, lastOutcome: null, tokensAvoidedTotal: 0 },
        });
      }
      if (path === "leaders/leader-eng/items") {
        return json({
          items: [],
          owedMailEvents: owedEvents,
          summary: {
            openCount: 0,
            inProgressCount: 0,
            waitingUserCount: 0,
            snoozedCount: 0,
            doneCount: 0,
            cancelledCount: 0,
            owedMailCount: owedEvents.length,
          },
        });
      }
      if (path === "leaders/leader-eng/items/ack-mail") {
        owedEvents = [];
        return json({ acknowledged: 1 });
      }
      if (path === "leaders/leader-eng/crews") {
        return json({
          crews: [],
          budget: { activeGlobal: 0, maxGlobal: 2, maxPerProject: 1, activeByProject: {}, activeCrewIds: [], queuedCount: 0 },
        });
      }
      if (path === "leaders/leader-eng/patrols") {
        return json({ patrols: [], runsByPatrolId: {}, summary: { totalCount: 0, enabledCount: 0, lastOutcome: null, tokensAvoidedTotal: 0 } });
      }
      if (path === "leaders/leader-eng/home") {
        homeFetches += 1;
        return json({
          home: {
            leaderId: "leader-eng",
            rootDir: "/tmp/nav-home",
            navigatorManifest: "capability_tier: propose",
            soul: "# Initial SOUL",
            soulSha256: "s1",
            crew: "# Initial CREW",
            crewSha256: "c1",
            privateMemory: `# Server Memory rev ${homeFetches}`,
            privateMemorySha256: "m1",
            privateNotes: [],
            groupScopes: [],
            skills: [],
          } satisfies NavigatorHomeSnapshot,
        });
      }
      if (path === "leaders/leader-eng/home/write") {
        return json({ error: "需要确认大幅记忆重写", code: "memory_guard_required" }, 409);
      }
      if (path === "squads") {
        return json({
          squads: [
            {
              id: "squad-initial",
              name: "护航 Squad",
              description: "",
              topology: "hub_only",
              hubLeaderId: "leader-eng",
              maxHops: 1,
              sequence: 1,
              frozenItems: [],
              status: "active",
              createdAt: 1000,
              updatedAt: 1000,
              members: [
                {
                  squadId: "squad-initial",
                  leaderId: "leader-eng",
                  roleLabel: "hub",
                  status: "active",
                  stoppedThroughSequence: 0,
                  frozenItems: [],
                  joinedAt: 1000,
                  updatedAt: 1000,
                },
                {
                  squadId: "squad-initial",
                  leaderId: "leader-sec",
                  roleLabel: "reviewer",
                  status: "active",
                  stoppedThroughSequence: 0,
                  frozenItems: [],
                  joinedAt: 1000,
                  updatedAt: 1000,
                },
              ],
              handoffs: [],
            } satisfies SquadRecord,
          ],
        });
      }
      if (path === "squads/squad-initial/handoffs") {
        return json({
          status: "failed",
          handoff: {
            handoffId: "sqh-fail-1",
            squadId: "squad-initial",
            squadSequence: 2,
            fromLeaderId: "leader-eng",
            toLeaderId: "leader-sec",
            parentHandoffId: null,
            hopCount: 1,
            itemId: null,
            projectId: String(body?.projectId ?? ""),
            title: String(body?.title ?? ""),
            message: String(body?.message ?? ""),
            requestedAction: "dispatch",
            escalationReasons: [],
            inquiryId: null,
            approvalGrant: "attenuated",
            state: "failed",
            targetThreadId: null,
            targetRunId: null,
            leaseEpoch: 0,
            leaseExpiresAt: null,
            outcome: null,
            lastError: "目标项目超出权限",
            createdAt: 2000,
            updatedAt: 2000,
          },
        });
      }
      return json({});
    }),
  );

  await page.viewport(900, 680);
  await using _screen = await render(
    <LeaderSupervisoryBar
      threadId={threadId}
      environmentId={EnvironmentId.make("local")}
      availableProjects={[
        { id: "proj-1", title: "Core App" },
        { id: "proj-2", title: "Security Repo" },
      ]}
    />,
    { router: "/" },
  );

  await page.getByRole("button", { name: "Needs You (1)" }).click();
  await expect.element(page.getByTestId("leader-owed-mail-events")).toBeVisible();
  await expect.element(page.getByTestId("leader-owed-mail-events")).toMatchTextContent(/\[flagged\] item-1 \(auto\)/);
  await page.getByTestId("leader-owed-mail-ack").click();
  await vi.waitFor(() => {
    expect(calls.some((c) => c.path === "leaders/leader-eng/items/ack-mail")).toBe(true);
  });
  await expect.element(page.getByTestId("leader-owed-mail-events")).not.toBeInTheDocument();

  await expect.element(page.getByTestId("navigator-peer-permissions-inq-peer-perm-1")).toBeVisible();
  await expect.element(page.getByTestId("navigator-peer-permissions-inq-peer-perm-1")).toMatchTextContent(/todo__list/);
  await expect.element(page.getByTestId("navigator-peer-permissions-inq-peer-perm-1")).toMatchTextContent(/proj-1/);

  await page.getByTestId("leader-workbench-button").click();
  await page.getByTestId("workbench-tab-home").click();
  const memInput = page.getByTestId("workbench-home-memory-input");
  await memInput.fill("# Unsaved local draft");
  await page.getByTestId("workbench-home-save-memory").click();
  await vi.waitFor(() => {
    const saveCall = calls.find((c) => c.path === "leaders/leader-eng/home/write" && c.body?.kind === "memory");
    expect(saveCall).toBeDefined();
    expect(saveCall?.body?.bypassDegradationCheck).toBeUndefined();
    expect(document.body.textContent).toContain("检测到大幅记忆重写");
  });
  await expect.element(memInput).toHaveValue("# Unsaved local draft");

  await page.getByTestId("workbench-tab-squads").click();
  await page.getByTestId("workbench-squad-handoff-project-squad-initial").selectOptions("proj-2");
  await page.getByTestId("workbench-squad-handoff-title-squad-initial").fill("跨项目安全检查");
  await page.getByTestId("workbench-squad-handoff-msg-squad-initial").fill("检查 proj-2");
  await page.getByTestId("workbench-squad-handoff-send-squad-initial").click();
  await vi.waitFor(() => {
    expect(
      calls.some(
        (c) =>
          c.path === "squads/squad-initial/handoffs" &&
          c.body?.projectId === "proj-2",
      ),
    ).toBe(true);
    expect(document.body.textContent).toContain("目标项目超出权限");
  });
});

it(
  "renders bound offer details (including implicit template tier), recovers from Home HTTP 409 SHA conflicts via Reload Latest, preserves base expectedSha256 across SHA refreshes while dirty, and skips /home polling on live tabs",
  async () => {
    stubDesktopBridge();
    const threadId = "xtwork-leader-leader-eng-r2-ui";
    const calls: Array<{ path: string; body?: Record<string, unknown> }> = [];
    let homeFetches = 0;
    let itemsFetches = 0;
    let crewsFetches = 0;
    let squadsFetches = 0;
    let currentMemorySha = "m1";
    let currentMemoryText = "# Initial server memory";

    const leaderRecord: LeaderOverview["leader"] = {
      id: "leader-eng",
      name: "研发领航员",
      avatar: "研",
      role: "技术搭档",
      status: "active",
      pinnedThreadId: threadId,
      awarenessScope: { kind: "projects", projectIds: ["proj-1"] },
      dispatchProjectIds: [],
      capabilityTier: "propose",
      pluginToolPolicy: { mode: "inherit" },
      ownerDmDesktopGrants: [],
      imPolicy: DEFAULT_IM_DELEGATION_POLICY,
      createdAt: 1,
      updatedAt: 1,
    };

    const inquiriesList: NavigatorInquiryRecord[] = [
      {
        id: "inq-offer-bound-1",
        leaderId: "leader-eng",
        threadId,
        runId: "r-offer-1",
        kind: "offer",
        status: "pending",
        title: "应用 PR Review 模板并开放 scoped_dispatch",
        summary: "请核对绑定动作、项目、模板与能力档位",
        payload: {
          actionType: "apply_template",
          rationale: "需要绑定到 Core App 项目",
          doneMeans: "模板与白名单生效",
          fields: {
            templateId: "pr_reviewer",
            projectId: "proj-1",
            itemId: "item-42",
            capabilityTier: "scoped_dispatch",
            dispatchProjectIds: ["proj-1"],
            pluginToolPolicy: { mode: "allow_list", allowedPluginIds: ["github"] },
          },
        },
        payloadHash: "hash-offer-bound-1",
        result: null,
        idempotencyKey: null,
        itemId: "item-42",
        createdAt: 1000,
        updatedAt: 1000,
        decidedAt: null,
      },
      {
        id: "inq-offer-tpl-default-1",
        leaderId: "leader-eng",
        threadId,
        runId: "r-offer-2",
        kind: "offer",
        status: "pending",
        title: "套用文档维护者模板",
        summary: "未显式传 tier 时应展示模板默认档位",
        payload: {
          actionType: "apply_template",
          rationale: "应用默认模板档位与工具策略",
          fields: {
            templateId: "doc_maintainer",
            pluginToolPolicy: { mode: "allowlist", tools: ["todo__list"] },
          },
        },
        payloadHash: "hash-offer-tpl-default-1",
        result: null,
        idempotencyKey: null,
        itemId: null,
        createdAt: 1001,
        updatedAt: 1001,
        decidedAt: null,
      },
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const fullUrl =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const urlObj = new URL(fullUrl, "http://localhost");
        const path = urlObj.pathname.replace(/^\/api\/xtwork\/im\//, "");
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : undefined;
        if (init?.method === "POST") calls.push({ path, body });
        const json = (data: unknown, status = 200) =>
          new Response(JSON.stringify(data), {
            status,
            headers: { "Content-Type": "application/json" },
          });

        if (path === "navigator/catalog") return json(sampleCatalog);
        if (path === "leaders") {
          return json({
            leaders: [
              {
                leader: leaderRecord,
                bindings: [],
                connections: [],
                needsYouCount: inquiriesList.length,
                runningCount: 0,
                pendingApprovalCount: 0,
                pausedPendingCount: 0,
                pendingInquiryCount: inquiriesList.length,
              },
            ],
          });
        }
        if (path === "leaders/leader-eng/overview") {
          return json({
            leader: leaderRecord,
            bindings: [],
            connections: [],
            pausedPending: [],
            needsYou: {
              snapshotSequence: 1,
              needsYouCount: inquiriesList.length,
              runningCount: 0,
              completedCount: 0,
              failedCount: 0,
              pendingApprovalCount: 0,
              threads: [],
            },
            approvals: [],
            pluginApprovals: [],
            inquiries: inquiriesList,
            crewBudget: {
              activeGlobal: 0,
              maxGlobal: 2,
              maxPerProject: 1,
              activeByProject: {},
              activeCrewIds: [],
              queuedCount: 0,
            },
          });
        }
        if (path.startsWith("leaders/leader-eng/items")) {
          itemsFetches += 1;
          return json({
            items: [],
            summary: {
              openCount: 0,
              inProgressCount: 0,
              waitingUserCount: 0,
              snoozedCount: 0,
              doneCount: 0,
              cancelledCount: 0,
              owedMailCount: 0,
            },
          });
        }
        if (path === "leaders/leader-eng/crews") {
          crewsFetches += 1;
          return json({
            crews: [],
            budget: {
              activeGlobal: 0,
              maxGlobal: 2,
              maxPerProject: 1,
              activeByProject: {},
              activeCrewIds: [],
              queuedCount: 0,
            },
          });
        }
        if (path === "leaders/leader-eng/patrols") {
          return json({
            patrols: [],
            runsByPatrolId: {},
            summary: { totalCount: 0, enabledCount: 0, lastOutcome: null, tokensAvoidedTotal: 0 },
          });
        }
        if (path === "squads") {
          squadsFetches += 1;
          return json({
            squads: [],
            budget: {
              activeGlobal: 0,
              maxGlobal: 2,
              maxPerProject: 1,
              activeByProject: {},
              activeCrewIds: [],
              queuedCount: 0,
            },
          });
        }
        if (path === "leaders/leader-eng/home") {
          homeFetches += 1;
          return json({
            home: {
              leaderId: "leader-eng",
              rootDir: "/tmp/leaders/leader-eng",
              navigatorManifest: "# NAVIGATOR",
              soul: "# SOUL",
              soulSha256: "s1",
              crew: "# CREW",
              crewSha256: "c1",
              privateMemory: currentMemoryText,
              privateMemorySha256: currentMemorySha,
              privateNotes: [],
              groupScopes: [],
              skills: [],
            } satisfies NavigatorHomeSnapshot,
          });
        }
        if (path === "leaders/leader-eng/home/write") {
          if (body?.kind === "soul") {
            currentMemorySha = "m2";
            currentMemoryText = "# Remote updated memory";
            return json({ status: "written", sha256: "s2" });
          }
          if (body?.kind === "memory") {
            if (body.expectedSha256 !== currentMemorySha) {
              return json({ error: "记忆文件在编辑期间已被更新，请重载后再保存。" }, 409);
            }
            currentMemorySha = "m3";
            currentMemoryText = String(body.content ?? "");
            return json({ status: "written", sha256: "m3" });
          }
          return json({ status: "written", sha256: "c2" });
        }
        return json({});
      }),
    );

    await page.viewport(760, 520);
    await using _screen = await render(
      <LeaderSupervisoryBar
        threadId={threadId}
        environmentId={EnvironmentId.make("local")}
        availableProjects={[{ id: "proj-1", title: "Core App" }]}
      />,
      { router: "/" },
    );

    await expect.element(page.getByRole("button", { name: "Needs You (2)" })).toBeVisible();
    await page.getByRole("button", { name: "Needs You (2)" }).click();
    const offerDetails = page.getByTestId("navigator-offer-details-inq-offer-bound-1");
    await expect.element(offerDetails).toBeVisible();
    await expect.element(offerDetails).toMatchTextContent(/action=apply_template/);
    await expect.element(offerDetails).toMatchTextContent(/project=proj-1/);
    await expect.element(offerDetails).toMatchTextContent(/item=item-42/);
    await expect.element(offerDetails).toMatchTextContent(/template=pr_reviewer/);
    await expect.element(offerDetails).toMatchTextContent(/tier=scoped_dispatch/);
    await expect.element(offerDetails).toMatchTextContent(/whitelist=proj-1/);
    await expect.element(offerDetails).toMatchTextContent(/github/);

    const tplDefaultDetails = page.getByTestId("navigator-offer-details-inq-offer-tpl-default-1");
    await expect.element(tplDefaultDetails).toBeVisible();
    await expect.element(tplDefaultDetails).toMatchTextContent(/template=doc_maintainer/);
    await expect.element(tplDefaultDetails).toMatchTextContent(/tier=propose/);
    await expect.element(tplDefaultDetails).toMatchTextContent(/plugins=.*todo__list/);

    await page.getByTestId("leader-workbench-button").click();
    await page.getByTestId("workbench-tab-home").click();
    await vi.waitFor(() => {
      expect(homeFetches).toBe(1);
    });

    const memInput = page.getByTestId("workbench-home-memory-input");
    await memInput.fill("# Unsaved dirty draft");
    await page.getByTestId("workbench-home-soul-input").fill("# Updated soul");
    await page.getByTestId("workbench-home-save-soul").click();

    await vi.waitFor(() => {
      expect(homeFetches).toBe(2);
    });
    await expect.element(page.getByText("private/MEMORY.md (m2)")).toBeVisible();
    await expect.element(memInput).toHaveValue("# Unsaved dirty draft");

    await page.getByTestId("workbench-home-save-memory").click();
    await vi.waitFor(() => {
      const memWrites = calls.filter(
        (c) => c.path === "leaders/leader-eng/home/write" && c.body?.kind === "memory",
      );
      expect(memWrites[0]?.body?.expectedSha256).toBe("m1");
    });
    await expect.element(page.getByTestId("workbench-home-conflict-banner")).toBeVisible();
    await expect.element(page.getByTestId("workbench-home-reload-btn")).toBeVisible();
    await page.getByTestId("workbench-home-reload-btn").click();
    await vi.waitFor(() => {
      expect(homeFetches).toBe(3);
    });
    await expect.element(memInput).toHaveValue("# Remote updated memory");

    await memInput.fill("# Rebased clean draft");
    await page.getByTestId("workbench-home-save-memory").click();
    await vi.waitFor(() => {
      const memWrites = calls.filter(
        (c) => c.path === "leaders/leader-eng/home/write" && c.body?.kind === "memory",
      );
      expect(memWrites.length).toBe(2);
      expect(memWrites[1]?.body?.expectedSha256).toBe("m2");
      expect(homeFetches).toBe(4);
    });

    const homeAfterSave = homeFetches;
    const itemsAfterSave = itemsFetches;
    const crewsBeforePoll = crewsFetches;
    await page.getByTestId("workbench-tab-crew-patrols").click();

    await vi.waitFor(
      () => {
        expect(crewsFetches).toBeGreaterThanOrEqual(crewsBeforePoll + 1);
      },
      { timeout: 7_000 },
    );
    expect(homeFetches).toBe(homeAfterSave);
    expect(itemsFetches).toBe(itemsAfterSave);

    const squadsBeforePoll = squadsFetches;
    await page.getByTestId("workbench-tab-squads").click();
    await vi.waitFor(
      () => {
        expect(squadsFetches).toBeGreaterThanOrEqual(squadsBeforePoll + 1);
      },
      { timeout: 7_000 },
    );
    expect(homeFetches).toBe(homeAfterSave);
    expect(itemsFetches).toBe(itemsAfterSave);
  },
  25_000,
);

it("workbench-home-reload-btn preserves dirty SOUL/CREW drafts on reload and keeps MEMORY draft + banner if reload fails", async () => {
  stubDesktopBridge();
  const threadId = "xtwork-leader-leader-eng-r4-reload";
  let homeFetches = 0;
  let failNextHomeFetch = false;

  const leaderRecord: LeaderOverview["leader"] = {
    id: "leader-eng",
    name: "研发领航员",
    avatar: "研",
    role: "技术搭档",
    status: "active",
    pinnedThreadId: threadId,
    awarenessScope: { kind: "projects", projectIds: ["proj-1"] },
    dispatchProjectIds: [],
    capabilityTier: "propose",
    pluginToolPolicy: { mode: "inherit" },
    ownerDmDesktopGrants: [],
    imPolicy: DEFAULT_IM_DELEGATION_POLICY,
    createdAt: 1,
    updatedAt: 1,
  };

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const fullUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const urlObj = new URL(fullUrl, "http://localhost");
      const path = urlObj.pathname.replace(/^\/api\/xtwork\/im\//, "");
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

      if (path === "navigator/catalog") return json(sampleCatalog);
      if (path === "leaders") {
        return json({
          leaders: [
            {
              leader: leaderRecord,
              bindings: [],
              connections: [],
              needsYouCount: 0,
              runningCount: 0,
              pendingApprovalCount: 0,
              pausedPendingCount: 0,
              pendingInquiryCount: 0,
            },
          ],
        });
      }
      if (path === "leaders/leader-eng/overview") {
        return json({
          leader: leaderRecord,
          bindings: [],
          connections: [],
          pausedPending: [],
          needsYou: {
            snapshotSequence: 1,
            needsYouCount: 0,
            runningCount: 0,
            completedCount: 0,
            failedCount: 0,
            pendingApprovalCount: 0,
            threads: [],
          },
          approvals: [],
          pluginApprovals: [],
          inquiries: [],
          patrolsSummary: { totalCount: 0, enabledCount: 0, lastOutcome: null, tokensAvoidedTotal: 0 },
        });
      }
      if (path.startsWith("leaders/leader-eng/items")) {
        return json({ items: [], summary: { openCount: 0, inProgressCount: 0, waitingUserCount: 0, snoozedCount: 0, doneCount: 0, cancelledCount: 0, owedMailCount: 0 } });
      }
      if (path === "leaders/leader-eng/crews") return json({ crews: [] });
      if (path === "leaders/leader-eng/patrols") return json({ patrols: [], runsByPatrolId: {} });
      if (path.startsWith("squads")) return json({ squads: [] });
      if (path === "leaders/leader-eng/home") {
        homeFetches += 1;
        if (failNextHomeFetch) {
          return json({ error: "模拟 Home 读取失败" }, 500);
        }
        const remoteUpdated = homeFetches >= 2;
        return json({
          home: {
            leaderId: "leader-eng",
            rootDir: "/tmp/leaders/leader-eng",
            navigatorManifest: "# NAV",
            soul: "# Initial SOUL",
            soulSha256: "soul-1",
            crew: "# Initial CREW",
            crewSha256: "crew-1",
            privateMemory: remoteUpdated ? "# Remote Memory v2" : "# Initial Memory",
            privateMemorySha256: remoteUpdated ? "mem-2" : "mem-1",
            privateNotes: [],
            groupScopes: [],
            skills: [],
          },
        });
      }
      if (path === "leaders/leader-eng/home/write" && body?.kind === "memory") {
        return json({ error: "记忆文件 SHA 不一致，请先重新加载最新版本。", code: "sha256_mismatch", actualSha256: "mem-2" }, 409);
      }
      return json({});
    }),
  );

  await page.viewport(900, 640);
  await using _screen = await render(
    <LeaderSupervisoryBar
      threadId={threadId}
      environmentId={EnvironmentId.make("local")}
      availableProjects={[{ id: "proj-1", title: "Core App" }]}
    />,
    { router: "/" },
  );

  await page.getByTestId("leader-workbench-button").click();
  await page.getByTestId("workbench-tab-home").click();

  const soulInput = page.getByTestId("workbench-home-soul-input");
  const crewInput = page.getByTestId("workbench-home-crew-input");
  const memInput = page.getByTestId("workbench-home-memory-input");
  await expect.element(memInput).toHaveValue("# Initial Memory");

  await soulInput.fill("# Unsaved dirty SOUL");
  await crewInput.fill("# Unsaved dirty CREW");
  await memInput.fill("# Unsaved dirty MEMORY");

  await page.getByTestId("workbench-home-save-memory").click();
  await expect.element(page.getByTestId("workbench-home-conflict-banner")).toBeVisible();

  failNextHomeFetch = true;
  await page.getByTestId("workbench-home-reload-btn").click();
  await expect.element(page.getByRole("alert")).toMatchTextContent(/模拟 Home 读取失败/);
  await expect.element(page.getByTestId("workbench-home-conflict-banner")).toBeVisible();
  await expect.element(memInput).toHaveValue("# Unsaved dirty MEMORY");
  await expect.element(soulInput).toHaveValue("# Unsaved dirty SOUL");
  await expect.element(crewInput).toHaveValue("# Unsaved dirty CREW");

  failNextHomeFetch = false;
  await page.getByTestId("workbench-home-reload-btn").click();
  await expect.element(page.getByTestId("workbench-home-conflict-banner")).not.toBeInTheDocument();
  await expect.element(memInput).toHaveValue("# Remote Memory v2");
  await expect.element(soulInput).toHaveValue("# Unsaved dirty SOUL");
  await expect.element(crewInput).toHaveValue("# Unsaved dirty CREW");
}, 20_000);

it("preserves unresolved MEMORY conflict banner and draft when saving SOUL succeeds (S4-P2.4)", async () => {
  stubDesktopBridge();
  const threadId = "xtwork-leader-leader-eng-r5-conflict";
  const writtenKinds: string[] = [];

  const leaderRecord: LeaderOverview["leader"] = {
    id: "leader-eng",
    name: "研发领航员",
    avatar: "研",
    role: "技术搭档",
    status: "active",
    pinnedThreadId: threadId,
    awarenessScope: { kind: "projects", projectIds: ["proj-1"] },
    dispatchProjectIds: [],
    capabilityTier: "propose",
    pluginToolPolicy: { mode: "inherit" },
    ownerDmDesktopGrants: [],
    imPolicy: DEFAULT_IM_DELEGATION_POLICY,
    createdAt: 1,
    updatedAt: 1,
  };

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const fullUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const urlObj = new URL(fullUrl, "http://localhost");
      const path = urlObj.pathname.replace(/^\/api\/xtwork\/im\//, "");
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

      if (path === "navigator/catalog") return json(sampleCatalog);
      if (path === "leaders") {
        return json({
          leaders: [
            {
              leader: leaderRecord,
              bindings: [],
              connections: [],
              needsYouCount: 0,
              runningCount: 0,
              pendingApprovalCount: 0,
              pausedPendingCount: 0,
              pendingInquiryCount: 0,
            },
          ],
        });
      }
      if (path === "leaders/leader-eng/overview") {
        return json({
          leader: leaderRecord,
          bindings: [],
          connections: [],
          pausedPending: [],
          needsYou: {
            snapshotSequence: 1,
            needsYouCount: 0,
            runningCount: 0,
            completedCount: 0,
            failedCount: 0,
            pendingApprovalCount: 0,
            threads: [],
          },
          approvals: [],
          pluginApprovals: [],
          inquiries: [],
          patrolsSummary: { totalCount: 0, enabledCount: 0, lastOutcome: null, tokensAvoidedTotal: 0 },
        });
      }
      if (path.startsWith("leaders/leader-eng/inquiries")) return json({ inquiries: [] });
      if (path.startsWith("leaders/leader-eng/items")) {
        return json({
          items: [],
          summary: {
            openCount: 0,
            inProgressCount: 0,
            waitingUserCount: 0,
            snoozedCount: 0,
            doneCount: 0,
            cancelledCount: 0,
            owedMailCount: 0,
          },
        });
      }
      if (path === "leaders/leader-eng/crews") return json({ crews: [] });
      if (path === "leaders/leader-eng/patrols") return json({ patrols: [], runsByPatrolId: {} });
      if (path.startsWith("squads")) return json({ squads: [] });
      if (path === "leaders/leader-eng/home") {
        return json({
          home: {
            leaderId: "leader-eng",
            rootDir: "/tmp/leaders/leader-eng",
            navigatorManifest: "# NAV",
            soul: writtenKinds.includes("soul") ? "# Saved SOUL R5" : "# Initial SOUL",
            soulSha256: writtenKinds.includes("soul") ? "soul-2" : "soul-1",
            crew: "# Initial CREW",
            crewSha256: "crew-1",
            privateMemory: "# Initial Memory",
            privateMemorySha256: "mem-1",
            privateNotes: [],
            groupScopes: [],
            skills: [],
          },
        });
      }
      if (path === "leaders/leader-eng/home/write") {
        writtenKinds.push(String(body?.kind ?? ""));
        if (body?.kind === "memory") {
          return json({ error: "记忆文件 SHA 不一致，请先重新加载最新版本。", code: "sha256_mismatch", actualSha256: "mem-2" }, 409);
        }
        return json({ saved: true });
      }
      return json({});
    }),
  );

  await page.viewport(900, 640);
  await using _screen = await render(
    <LeaderSupervisoryBar
      threadId={threadId}
      environmentId={EnvironmentId.make("local")}
      availableProjects={[{ id: "proj-1", title: "Core App" }]}
    />,
    { router: "/" },
  );

  await page.getByTestId("leader-workbench-button").click();
  await page.getByTestId("workbench-tab-home").click();

  const soulInput = page.getByTestId("workbench-home-soul-input");
  const memInput = page.getByTestId("workbench-home-memory-input");
  await expect.element(memInput).toHaveValue("# Initial Memory");

  await memInput.fill("# Unsaved dirty MEMORY");
  await page.getByTestId("workbench-home-save-memory").click();
  await expect.element(page.getByTestId("workbench-home-conflict-banner")).toBeVisible();
  await expect.element(page.getByTestId("workbench-home-reload-btn")).toBeVisible();

  await soulInput.fill("# Saved SOUL R5");
  await page.getByTestId("workbench-home-save-soul").click();
  await expect.element(soulInput).toHaveValue("# Saved SOUL R5");
  await expect.element(page.getByTestId("workbench-home-conflict-banner")).toBeVisible();
  await expect.element(page.getByTestId("workbench-home-reload-btn")).toBeVisible();
  await expect.element(memInput).toHaveValue("# Unsaved dirty MEMORY");
  expect(writtenKinds).toEqual(["memory", "soul"]);
}, 20_000);

it("preserves edits typed into MEMORY.md while a save is in flight, updates base SHA for subsequent saves, and renders update_item offer details", async () => {
  stubDesktopBridge();
  const threadId = "xtwork-leader-leader-eng-r6ui";
  const engLeader: LeaderOverview["leader"] = {
    id: "leader-eng",
    name: "架构领航员",
    avatar: "架",
    role: "技术搭档",
    status: "active",
    pinnedThreadId: threadId,
    awarenessScope: { kind: "projects", projectIds: ["proj-1"] },
    dispatchProjectIds: ["proj-1"],
    capabilityTier: "propose",
    pluginToolPolicy: { mode: "inherit" },
    ownerDmDesktopGrants: [],
    imPolicy: DEFAULT_IM_DELEGATION_POLICY,
    createdAt: 1,
    updatedAt: 1,
  };

  let serverMemory = "# Memory V1";
  let serverSha = "sha-v1";
  const memoryWrites: Array<{ readonly content: string; readonly expectedSha256?: string }> = [];
  let releaseFirstSave: (() => void) | null = null;
  let firstSaveEnteredResolve: (() => void) | null = null;
  const firstSaveEntered = new Promise<void>((resolve) => {
    firstSaveEnteredResolve = resolve;
  });

  const updateItemInquiry: NavigatorInquiryRecord = {
    id: "inq-offer-upd-r6",
    leaderId: "leader-eng",
    threadId,
    runId: "run-offer-upd",
    kind: "offer",
    status: "pending",
    title: "更新事项提案",
    summary: "更新事项状态与截止说明",
    payload: {
      actionType: "update_item",
      rationale: "更新事项状态与截止说明",
      fields: {
        itemId: "item-r6-1",
        title: "R6 Updated Title",
        status: "in_progress",
        priority: "high",
        doneMeans: "All R6 tests green",
        expectedVersion: 3,
        note: "Carry over to R6",
      },
    },
    payloadHash: "hash-offer-upd-r6",
    result: null,
    idempotencyKey: null,
    itemId: "item-r6-1",
    createdAt: 1000,
    updatedAt: 1000,
    decidedAt: null,
  };

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const fullUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const urlObj = new URL(fullUrl, "http://localhost");
      const path = urlObj.pathname.replace(/^\/api\/xtwork\/im\//, "");
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

      if (path === "navigator/catalog") return json(sampleCatalog);
      if (path === "leaders") {
        return json({
          leaders: [
            {
              leader: engLeader,
              bindings: [],
              connections: [],
              needsYouCount: 1,
              runningCount: 0,
              pendingApprovalCount: 0,
              pausedPendingCount: 0,
              pendingInquiryCount: 1,
            },
          ],
        });
      }
      if (path === "leaders/leader-eng/overview") {
        return json({
          leader: engLeader,
          bindings: [],
          connections: [],
          pausedPending: [],
          needsYou: {
            snapshotSequence: 1,
            needsYouCount: 1,
            runningCount: 0,
            completedCount: 0,
            failedCount: 0,
            pendingApprovalCount: 0,
            threads: [],
          },
          approvals: [],
          pluginApprovals: [],
          inquiries: [updateItemInquiry],
          crewBudget: {
            activeGlobal: 0,
            maxGlobal: 2,
            maxPerProject: 1,
            activeByProject: {},
            activeCrewIds: [],
            queuedCount: 0,
          },
          patrolsSummary: { totalCount: 0, enabledCount: 0, lastOutcome: null, tokensAvoidedTotal: 0 },
        });
      }
      if (path.startsWith("leaders/leader-eng/inquiries")) return json({ inquiries: [updateItemInquiry] });
      if (path.startsWith("leaders/leader-eng/items")) {
        return json({
          items: [],
          summary: {
            openCount: 0,
            inProgressCount: 0,
            waitingUserCount: 0,
            snoozedCount: 0,
            doneCount: 0,
            cancelledCount: 0,
            owedMailCount: 0,
          },
        });
      }
      if (path === "leaders/leader-eng/crews") return json({ crews: [] });
      if (path === "leaders/leader-eng/patrols") return json({ patrols: [], runsByPatrolId: {} });
      if (path.startsWith("squads")) return json({ squads: [] });
      if (path === "leaders/leader-eng/home") {
        return json({
          home: {
            leaderId: "leader-eng",
            rootDir: "/tmp/leaders/leader-eng",
            navigatorManifest: "# NAV",
            soul: "# SOUL",
            soulSha256: "soul-1",
            crew: "# CREW",
            crewSha256: "crew-1",
            privateMemory: serverMemory,
            privateMemorySha256: serverSha,
            privateNotes: [],
            groupScopes: [],
            skills: [],
          },
        });
      }
      if (path === "leaders/leader-eng/home/write" && body?.kind === "memory") {
        const content = String(body.content ?? "");
        const expectedSha256 = typeof body.expectedSha256 === "string" ? body.expectedSha256 : undefined;
        memoryWrites.push({ content, expectedSha256 });
        if (memoryWrites.length === 1) {
          firstSaveEnteredResolve?.();
          await new Promise<void>((resolve) => {
            releaseFirstSave = resolve;
          });
          serverMemory = content;
          serverSha = "sha-v2";
          return json({ status: "written", sha256: serverSha });
        }
        serverMemory = content;
        serverSha = "sha-v3";
        return json({ status: "written", sha256: serverSha });
      }
      return json({});
    }),
  );

  await page.viewport(900, 640);
  await using _screen = await render(
    <LeaderSupervisoryBar
      threadId={threadId}
      environmentId={EnvironmentId.make("local")}
      availableProjects={[{ id: "proj-1", title: "Core App" }]}
    />,
    { router: "/" },
  );

  await expect.element(page.getByRole("button", { name: "Needs You (1)" })).toBeVisible();
  await page.getByRole("button", { name: "Needs You (1)" }).click();
  const offerDetails = page.getByTestId("navigator-offer-details-inq-offer-upd-r6");
  await expect
    .element(offerDetails)
    .toHaveTextContent(
      "action=update_item · item=item-r6-1 · title=R6 Updated Title · status=in_progress · priority=high · doneMeans=All R6 tests green · expectedVersion=3 · note=Carry over to R6",
    );
  await page.getByRole("button", { name: "Needs You (1)" }).click();

  await page.getByTestId("leader-workbench-button").click();
  await page.getByTestId("workbench-tab-home").click();

  const memInput = page.getByTestId("workbench-home-memory-input");
  await expect.element(memInput).toHaveValue("# Memory V1");

  await memInput.fill("# Memory V2");
  await page.getByTestId("workbench-home-save-memory").click();
  await firstSaveEntered;

  await memInput.fill("# Memory V3 Typed While Saving");
  releaseFirstSave?.();

  await expect.element(page.getByTestId("workbench-home-save-memory")).toBeEnabled();
  await expect.element(memInput).toHaveValue("# Memory V3 Typed While Saving");

  await page.getByTestId("workbench-home-save-memory").click();
  await vi.waitFor(() => {
    expect(memoryWrites.length).toBe(2);
  });
  expect(memoryWrites[0]?.expectedSha256).toBe("sha-v1");
  expect(memoryWrites[1]?.expectedSha256).toBe("sha-v2");
  expect(memoryWrites[1]?.content).toBe("# Memory V3 Typed While Saving");
}, 20_000);

it("closes Round-7 UI gaps: ignores stale delayed /home read after SOUL save, preserves MEMORY typed during Reload Latest, and displays empty-string clears & dispatch_crew prompt in offer cards", async () => {
  stubDesktopBridge();
  const threadId = "xtwork-leader-r7-ui";
  let serverSoul = "# Old SOUL";
  let serverSoulSha = "soul-old";
  let serverMemory = "# Memory Remote V2";
  let serverMemorySha = "mem-sha-v2";
  let homeCallCount = 0;
  let releaseDelayedHome: (() => void) | undefined;
  let releaseReloadHome: (() => void) | undefined;
  let delayedHomeEnteredResolve: (() => void) | undefined;
  const delayedHomeEntered = new Promise<void>((resolve) => {
    delayedHomeEnteredResolve = resolve;
  });
  let reloadHomeEnteredResolve: (() => void) | undefined;
  const reloadHomeEntered = new Promise<void>((resolve) => {
    reloadHomeEnteredResolve = resolve;
  });
  let delayNextHomeRead = false;
  let delayReloadRead = false;
  const soulWrites: string[] = [];
  const memoryWrites: Array<{ readonly content: string; readonly expectedSha256?: string }> = [];

  const r7Leader: LeaderOverview["leader"] = {
    id: "leader-r7",
    name: "R7 Navigator",
    avatar: "航",
    role: serverSoul,
    status: "active",
    pinnedThreadId: threadId,
    awarenessScope: { kind: "projects", projectIds: ["proj-1"] },
    dispatchProjectIds: ["proj-1"],
    capabilityTier: "scoped_dispatch",
    pluginToolPolicy: { mode: "inherit" },
    ownerDmDesktopGrants: [],
    imPolicy: DEFAULT_IM_DELEGATION_POLICY,
    createdAt: 1,
    updatedAt: 1,
  };

  const inquiriesList: NavigatorInquiryRecord[] = [
    {
      id: "inq-r7-clear",
      leaderId: "leader-r7",
      threadId,
      runId: null,
      kind: "offer",
      title: "Clear description offer",
      summary: "Clear description",
      status: "pending",
      payloadHash: "hash-r7-clear",
      itemId: "item-r7-1",
      payload: {
        actionType: "update_item",
        rationale: "Clear stale description",
        fields: {
          itemId: "item-r7-1",
          description: "",
          expectedVersion: 2,
        },
      },
      result: null,
      idempotencyKey: null,
      createdAt: 1,
      updatedAt: 1,
      decidedAt: null,
    },
    {
      id: "inq-r7-crew-prompt",
      leaderId: "leader-r7",
      threadId,
      runId: null,
      kind: "offer",
      title: "Dispatch crew prompt offer",
      summary: "Run migration",
      status: "pending",
      payloadHash: "hash-r7-crew",
      itemId: null,
      payload: {
        actionType: "dispatch_crew",
        rationale: "Execute carefully",
        fields: {
          projectId: "proj-1",
          title: "Fix pipeline",
          prompt: "Inspect CI logs and patch failing step",
        },
      },
      result: null,
      idempotencyKey: null,
      createdAt: 2,
      updatedAt: 2,
      decidedAt: null,
    },
  ];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const fullUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(fullUrl, "http://localhost");
      const path = url.pathname.replace(/^\/api\/xtwork\/im\//, "");
      const body =
        typeof init?.body === "string" && init.body.length > 0
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

      if (path === "navigator/catalog") return json(sampleCatalog);
      if (path === "leaders") {
        return json({
          leaders: [
            {
              leader: { ...r7Leader, role: serverSoul },
              bindings: [],
              connections: [],
              needsYouCount: inquiriesList.length,
              runningCount: 0,
              pendingApprovalCount: 0,
              pausedPendingCount: 0,
              pendingInquiryCount: inquiriesList.length,
            },
          ],
        });
      }
      if (path === "leaders/leader-r7/overview") {
        return json({
          leader: { ...r7Leader, role: serverSoul },
          bindings: [],
          connections: [],
          pausedPending: [],
          needsYou: {
            snapshotSequence: 1,
            needsYouCount: inquiriesList.length,
            runningCount: 0,
            completedCount: 0,
            failedCount: 0,
            pendingApprovalCount: 0,
            threads: [],
          },
          approvals: [],
          pluginApprovals: [],
          inquiries: inquiriesList,
          crewBudget: {
            activeGlobal: 0,
            maxGlobal: 2,
            maxPerProject: 1,
            activeByProject: {},
            activeCrewIds: [],
            queuedCount: 0,
          },
          patrolsSummary: { totalCount: 0, enabledCount: 0, lastOutcome: null, tokensAvoidedTotal: 0 },
        });
      }
      if (path.startsWith("leaders/leader-r7/inquiries")) {
        return json({ inquiries: inquiriesList });
      }
      if (path.startsWith("leaders/leader-r7/items")) {
        return json({
          items: [],
          summary: {
            openCount: 0,
            inProgressCount: 0,
            waitingUserCount: 0,
            snoozedCount: 0,
            doneCount: 0,
            cancelledCount: 0,
            owedMailCount: 0,
          },
        });
      }
      if (path === "leaders/leader-r7/crews") {
        return json({
          crews: [],
          budget: {
            activeGlobal: 0,
            maxGlobal: 2,
            maxPerProject: 1,
            activeByProject: {},
            activeCrewIds: [],
            queuedCount: 0,
          },
        });
      }
      if (path === "leaders/leader-r7/patrols") {
        return json({
          patrols: [],
          runsByPatrolId: {},
          summary: { totalCount: 0, enabledCount: 0, lastOutcome: null, tokensAvoidedTotal: 0 },
        });
      }
      if (path.startsWith("squads")) {
        return json({
          squads: [],
          budget: {
            activeGlobal: 0,
            maxGlobal: 2,
            maxPerProject: 1,
            activeByProject: {},
            activeCrewIds: [],
            queuedCount: 0,
          },
        });
      }
      if (path === "leaders/leader-r7/home") {
        homeCallCount += 1;
        if (delayNextHomeRead) {
          delayNextHomeRead = false;
          const staleSoul = serverSoul;
          const staleSoulSha = serverSoulSha;
          delayedHomeEnteredResolve?.();
          await new Promise<void>((resolve) => {
            releaseDelayedHome = resolve;
          });
          return json({
            home: {
              leaderId: "leader-r7",
              rootDir: "/tmp/leaders/leader-r7",
              navigatorManifest: "# NAV",
              soul: staleSoul,
              soulSha256: staleSoulSha,
              crew: "# CREW",
              crewSha256: "crew-1",
              privateMemory: serverMemory,
              privateMemorySha256: serverMemorySha,
              privateNotes: [],
              groupScopes: [],
              skills: [],
            },
          });
        }
        if (delayReloadRead) {
          delayReloadRead = false;
          reloadHomeEnteredResolve?.();
          await new Promise<void>((resolve) => {
            releaseReloadHome = resolve;
          });
        }
        return json({
          home: {
            leaderId: "leader-r7",
            rootDir: "/tmp/leaders/leader-r7",
            navigatorManifest: "# NAV",
            soul: serverSoul,
            soulSha256: serverSoulSha,
            crew: "# CREW",
            crewSha256: "crew-1",
            privateMemory: serverMemory,
            privateMemorySha256: serverMemorySha,
            privateNotes: [],
            groupScopes: [],
            skills: [],
          },
        });
      }
      if (path === "leaders/leader-r7/home/write") {
        if (body?.kind === "soul") {
          serverSoul = String(body.content ?? "");
          serverSoulSha = `soul-${soulWrites.length + 1}`;
          soulWrites.push(serverSoul);
          return json({ status: "written", sha256: serverSoulSha });
        }
        if (body?.kind === "memory") {
          const content = String(body.content ?? "");
          const expectedSha256 = typeof body.expectedSha256 === "string" ? body.expectedSha256 : undefined;
          memoryWrites.push({ content, expectedSha256 });
          if (expectedSha256 !== serverMemorySha) {
            return json({ error: "409 conflict" }, 409);
          }
          serverMemory = content;
          serverMemorySha = "mem-sha-v3";
          return json({ status: "written", sha256: serverMemorySha });
        }
      }
      return json({});
    }),
  );

  await page.viewport(900, 640);
  await using _screen = await render(
    <LeaderSupervisoryBar
      threadId={threadId}
      environmentId={EnvironmentId.make("local")}
      availableProjects={[{ id: "proj-1", title: "Core App" }]}
    />,
    { router: "/" },
  );

  await expect.element(page.getByRole("button", { name: "Needs You (2)" })).toBeVisible();
  await page.getByRole("button", { name: "Needs You (2)" }).click();
  await expect
    .element(page.getByTestId("navigator-offer-details-inq-r7-clear"))
    .toHaveTextContent("action=update_item · item=item-r7-1 · description=(清空) · expectedVersion=2");
  await expect
    .element(page.getByTestId("navigator-offer-details-inq-r7-crew-prompt"))
    .toHaveTextContent(
      "action=dispatch_crew · project=proj-1 · title=Fix pipeline · prompt=Inspect CI logs and patch failing step",
    );
  await page.getByRole("button", { name: "Needs You (2)" }).click();

  await page.getByTestId("leader-workbench-button").click();
  await page.getByTestId("workbench-tab-home").click();
  const soulInput = page.getByTestId("workbench-home-soul-input");
  await expect.element(soulInput).toHaveValue("# Old SOUL");

  await page.getByTestId("workbench-tab-items").click();
  delayNextHomeRead = true;
  await page.getByRole("checkbox", { name: "显示已完结" }).click();
  await delayedHomeEntered;

  await page.getByTestId("workbench-tab-home").click();
  await soulInput.fill("# Fresh Saved SOUL");
  await page.getByTestId("workbench-home-save-soul").click();
  await vi.waitFor(() => {
    expect(soulWrites).toEqual(["# Fresh Saved SOUL"]);
  });

  releaseDelayedHome?.();
  await new Promise((resolve) => setTimeout(resolve, 60));
  await expect.element(soulInput).toHaveValue("# Fresh Saved SOUL");

  const memInput = page.getByTestId("workbench-home-memory-input");
  await expect.element(memInput).toHaveValue("# Memory Remote V2");
  serverMemory = "# Remote V2 Changed On Server";
  serverMemorySha = "mem-sha-v2-server";
  await memInput.fill("# Local Conflicting Memory");
  await page.getByTestId("workbench-home-save-memory").click();
  await expect.element(page.getByTestId("workbench-home-conflict-banner")).toBeVisible();

  delayReloadRead = true;
  await page.getByTestId("workbench-home-reload-btn").click();
  await reloadHomeEntered;
  await memInput.fill("# Typed While Reloading");
  releaseReloadHome?.();

  await expect.element(page.getByTestId("workbench-home-conflict-banner")).not.toBeInTheDocument();
  await expect.element(memInput).toHaveValue("# Typed While Reloading");
  await page.getByTestId("workbench-home-save-memory").click();
  await vi.waitFor(() => {
    expect(memoryWrites.length).toBe(2);
  });
  expect(memoryWrites[1]?.expectedSha256).toBe("mem-sha-v2-server");
  expect(memoryWrites[1]?.content).toBe("# Typed While Reloading");
  expect(homeCallCount).toBeGreaterThanOrEqual(3);
}, 20_000);

it("closes Round-9 UI drawer reuse races: switching A->B mid-save keeps B Save enabled, A Reload 503 does not bleed into B, and stale A->B->A loadAll does not overwrite latest Squads", async () => {
  stubDesktopBridge();
  let releaseSaveA: (() => void) | null = null;
  let saveAEnteredResolve: (() => void) | null = null;
  const saveAEntered = new Promise<void>((resolve) => {
    saveAEnteredResolve = resolve;
  });
  let armedReloadConflictA = false;
  let rejectReloadA: (() => void) | null = null;
  let reloadAEnteredResolve: (() => void) | null = null;
  const reloadAEntered = new Promise<void>((resolve) => {
    reloadAEnteredResolve = resolve;
  });
  let staleSquadsAEnteredResolve: (() => void) | null = null;
  const staleSquadsAEntered = new Promise<void>((resolve) => {
    staleSquadsAEnteredResolve = resolve;
  });
  let releaseStaleSquadsA: (() => void) | null = null;
  let squadsACalls = 0;

  const makeSquad = (id: string, name: string, hubLeaderId: string): SquadRecord => ({
    id,
    name,
    description: "",
    topology: "hub_only",
    maxHops: 1,
    sequence: 0,
    hubLeaderId,
    status: "active",
    frozenItems: [],
    members: [],
    handoffs: [],
    createdAt: 1,
    updatedAt: 1,
  });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const fullUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const urlObj = new URL(fullUrl, "http://localhost");
      const path = urlObj.pathname.replace(/^\/api\/xtwork\/im\//, "");
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

      if (path === "leaders") return json({ leaders: [] });
      if (path.endsWith("/items")) {
        return json({
          items: [],
          summary: {
            openCount: 0,
            inProgressCount: 0,
            waitingUserCount: 0,
            snoozedCount: 0,
            doneCount: 0,
            cancelledCount: 0,
            owedMailCount: 0,
          },
        });
      }
      if (path.endsWith("/crews")) return json({ crews: [] });
      if (path.endsWith("/patrols")) return json({ patrols: [], runsByPatrolId: {} });
      if (path === "squads") {
        const lid = urlObj.searchParams.get("leaderId") ?? "";
        if (lid === "leader-a") {
          squadsACalls += 1;
          if (squadsACalls === 1) {
            return json({ squads: [makeSquad("sq-a-v1", "Visit 1 Squad A", "leader-a")] });
          }
          if (squadsACalls === 2) {
            staleSquadsAEnteredResolve?.();
            await new Promise<void>((resolve) => {
              releaseStaleSquadsA = resolve;
            });
            return json({ squads: [makeSquad("sq-a-stale", "Stale Visit 2 Squad A", "leader-a")] });
          }
          return json({ squads: [makeSquad("sq-a-fresh", "Fresh Visit 3 Squad A", "leader-a")] });
        }
        return json({ squads: [makeSquad("sq-b", "Squad B", "leader-b")] });
      }
      if (path === "leaders/leader-a/home") {
        if (armedReloadConflictA && rejectReloadA === null) {
          armedReloadConflictA = false;
          reloadAEnteredResolve?.();
          await new Promise<void>((resolve) => {
            rejectReloadA = resolve;
          });
          return json({ error: "A Reload 503 Error" }, 503);
        }
        return json({
          home: {
            leaderId: "leader-a",
            rootDir: "/tmp/a",
            navigatorManifest: "# A",
            soul: "# SOUL A",
            soulSha256: "sa-1",
            crew: "# CREW A",
            crewSha256: "ca-1",
            privateMemory: "# MEM A",
            privateMemorySha256: "ma-1",
            privateNotes: [],
            groupScopes: [],
            skills: [],
          },
        });
      }
      if (path === "leaders/leader-b/home") {
        return json({
          home: {
            leaderId: "leader-b",
            rootDir: "/tmp/b",
            navigatorManifest: "# B",
            soul: "# SOUL B",
            soulSha256: "sb-1",
            crew: "# CREW B",
            crewSha256: "cb-1",
            privateMemory: "# MEM B",
            privateMemorySha256: "mb-1",
            privateNotes: [],
            groupScopes: [],
            skills: [],
          },
        });
      }
      if (path === "leaders/leader-a/home/write") {
        if (body?.kind === "memory") {
          armedReloadConflictA = true;
          return json({ error: "SHA mismatch", code: "sha256_mismatch" }, 409);
        }
        saveAEnteredResolve?.();
        saveAEnteredResolve = null;
        await new Promise<void>((resolve) => {
          releaseSaveA = resolve;
        });
        return json({ status: "written", sha256: "sa-2" });
      }
      return json({});
    }),
  );

  await page.viewport(900, 640);
  const screen = await render(
    <NavigatorWorkbenchDrawer
      open={true}
      leaderId="leader-a"
      leaderName="Leader A"
      projects={[{ id: "proj-1", title: "Core App" }]}
      isEn={true}
      onClose={() => {}}
    />,
    { router: "/" },
  );
  try {
    await page.getByTestId("workbench-tab-home").click();
    await page.getByTestId("workbench-home-soul-input").fill("# SOUL A Saved");
    await page.getByTestId("workbench-home-save-soul").click();
    await saveAEntered;

    await screen.rerender(
      <NavigatorWorkbenchDrawer
        open={true}
        leaderId="leader-b"
        leaderName="Leader B"
        projects={[{ id: "proj-1", title: "Core App" }]}
        isEn={true}
        onClose={() => {}}
      />,
    );
    await expect.element(page.getByTestId("workbench-home-soul-input")).toHaveValue("# SOUL B");
    releaseSaveA?.();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await expect.element(page.getByTestId("workbench-home-save-soul")).toBeEnabled();

    await screen.rerender(
      <NavigatorWorkbenchDrawer
        open={true}
        leaderId="leader-a"
        leaderName="Leader A"
        projects={[{ id: "proj-1", title: "Core App" }]}
        isEn={true}
        onClose={() => {}}
      />,
    );
    await staleSquadsAEntered;

    await screen.rerender(
      <NavigatorWorkbenchDrawer
        open={true}
        leaderId="leader-b"
        leaderName="Leader B"
        projects={[{ id: "proj-1", title: "Core App" }]}
        isEn={true}
        onClose={() => {}}
      />,
    );
    await expect.element(page.getByTestId("workbench-home-soul-input")).toHaveValue("# SOUL B");

    await screen.rerender(
      <NavigatorWorkbenchDrawer
        open={true}
        leaderId="leader-a"
        leaderName="Leader A"
        projects={[{ id: "proj-1", title: "Core App" }]}
        isEn={true}
        onClose={() => {}}
      />,
    );
    await page.getByTestId("workbench-tab-squads").click();
    await expect.element(page.getByText("Fresh Visit 3 Squad A")).toBeVisible();
    releaseStaleSquadsA?.();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await expect.element(page.getByText("Fresh Visit 3 Squad A")).toBeVisible();
    await expect.element(page.getByText("Stale Visit 2 Squad A")).not.toBeInTheDocument();

    await page.getByTestId("workbench-tab-home").click();
    await page.getByTestId("workbench-home-memory-input").fill("# Trigger Conflict A");
    await page.getByTestId("workbench-home-save-memory").click();
    await expect.element(page.getByTestId("workbench-home-reload-btn")).toBeVisible();
    await page.getByTestId("workbench-home-reload-btn").click();
    await reloadAEntered;

    await screen.rerender(
      <NavigatorWorkbenchDrawer
        open={true}
        leaderId="leader-b"
        leaderName="Leader B"
        projects={[{ id: "proj-1", title: "Core App" }]}
        isEn={true}
        onClose={() => {}}
      />,
    );
    await expect.element(page.getByTestId("workbench-home-soul-input")).toHaveValue("# SOUL B");
    rejectReloadA?.();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await expect.element(page.getByText("A Reload 503 Error")).not.toBeInTheDocument();
  } finally {
    await screen.unmount();
  }
}, 25_000);

it("closes Round-10 UI drawer & supervisory bar races: 4s quiet poll does not cancel delayed initial /home, switching leader clears stale squads on 503, mid-create switch preserves B item draft, and late A overview refresh does not unmount B drawer", async () => {
  stubDesktopBridge();

  let releaseDelayedHomeA: (() => void) | null = null;
  let delayedHomeAEnteredResolve: (() => void) | null = null;
  const delayedHomeAEntered = new Promise<void>((resolve) => {
    delayedHomeAEnteredResolve = resolve;
  });
  let holdNextHomeA = true;
  let squadsAPollCount = 0;

  let failHomeB = false;

  let releaseCreateItemA: (() => void) | null = null;
  let createItemAEnteredResolve: (() => void) | null = null;
  const createItemAEntered = new Promise<void>((resolve) => {
    createItemAEnteredResolve = resolve;
  });

  const makeSquad = (id: string, name: string, hubLeaderId: string): SquadRecord => ({
    id,
    name,
    description: "",
    topology: "hub_only",
    maxHops: 1,
    sequence: 0,
    hubLeaderId,
    status: "active",
    frozenItems: [],
    members: [],
    handoffs: [],
    createdAt: 1,
    updatedAt: 1,
  });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const fullUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const urlObj = new URL(fullUrl, "http://localhost");
      const path = urlObj.pathname.replace(/^\/api\/xtwork\/im\//, "");
      const method = (init?.method ?? "GET").toUpperCase();
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

      if (path === "leaders") return json({ leaders: [] });
      if (path === "leaders/leader-a/items" && method === "POST") {
        createItemAEnteredResolve?.();
        createItemAEnteredResolve = null;
        await new Promise<void>((resolve) => {
          releaseCreateItemA = resolve;
        });
        return json({ item: { id: "item-a-1", version: 1 } });
      }
      if (path.endsWith("/items")) {
        return json({
          items: [],
          summary: {
            openCount: 0,
            inProgressCount: 0,
            waitingUserCount: 0,
            snoozedCount: 0,
            doneCount: 0,
            cancelledCount: 0,
            owedMailCount: 0,
          },
        });
      }
      if (path.endsWith("/crews")) return json({ crews: [] });
      if (path.endsWith("/patrols")) return json({ patrols: [], runsByPatrolId: {} });
      if (path === "squads") {
        const lid = urlObj.searchParams.get("leaderId") ?? "";
        if (lid === "leader-a") {
          squadsAPollCount += 1;
          return json({ squads: [makeSquad("sq-r10-a", "Squad A R10", "leader-a")] });
        }
        return json({ squads: [] });
      }
      if (path === "leaders/leader-a/home") {
        if (holdNextHomeA) {
          holdNextHomeA = false;
          delayedHomeAEnteredResolve?.();
          await new Promise<void>((resolve) => {
            releaseDelayedHomeA = resolve;
          });
        }
        return json({
          home: {
            leaderId: "leader-a",
            rootDir: "/tmp/a",
            navigatorManifest: "# A",
            soul: "# SOUL A Delayed",
            soulSha256: "sa-r10",
            crew: "# CREW A",
            crewSha256: "ca-r10",
            privateMemory: "# MEM A",
            privateMemorySha256: "ma-r10",
            privateNotes: [],
            groupScopes: [],
            skills: [],
          },
        });
      }
      if (path === "leaders/leader-b/home") {
        if (failHomeB) {
          return json({ error: "B Home 503" }, 503);
        }
        return json({
          home: {
            leaderId: "leader-b",
            rootDir: "/tmp/b",
            navigatorManifest: "# B",
            soul: "# SOUL B",
            soulSha256: "sb-r10",
            crew: "# CREW B",
            crewSha256: "cb-r10",
            privateMemory: "# MEM B",
            privateMemorySha256: "mb-r10",
            privateNotes: [],
            groupScopes: [],
            skills: [],
          },
        });
      }
      return json({});
    }),
  );

  await page.viewport(900, 640);
  const screen = await render(
    <NavigatorWorkbenchDrawer
      open={true}
      leaderId="leader-a"
      leaderName="Leader A"
      projects={[{ id: "proj-1", title: "Core App" }]}
      isEn={true}
      onClose={() => {}}
    />,
    { router: "/" },
  );
  try {
    await delayedHomeAEntered;
    await page.getByTestId("workbench-tab-squads").click();
    await vi.waitFor(
      () => {
        expect(squadsAPollCount).toBeGreaterThanOrEqual(2);
      },
      { timeout: 8_000 },
    );
    releaseDelayedHomeA?.();
    await page.getByTestId("workbench-tab-home").click();
    await expect.element(page.getByTestId("workbench-home-soul-input")).toHaveValue("# SOUL A Delayed");
    await expect.element(page.getByText("Loading...")).not.toBeInTheDocument();

    failHomeB = true;
    await screen.rerender(
      <NavigatorWorkbenchDrawer
        open={true}
        leaderId="leader-b"
        leaderName="Leader B"
        projects={[{ id: "proj-1", title: "Core App" }]}
        isEn={true}
        onClose={() => {}}
      />,
    );
    await page.getByTestId("workbench-tab-squads").click();
    await expect.element(page.getByText("Squad A R10")).not.toBeInTheDocument();

    failHomeB = false;
    await screen.rerender(
      <NavigatorWorkbenchDrawer
        open={true}
        leaderId="leader-a"
        leaderName="Leader A"
        projects={[{ id: "proj-1", title: "Core App" }]}
        isEn={true}
        onClose={() => {}}
      />,
    );
    await page.getByTestId("workbench-tab-items").click();
    await page.getByTestId("workbench-item-title-input").fill("Item For A");
    await page.getByTestId("workbench-item-done-means-input").fill("Done For A");
    await page.getByTestId("workbench-item-create-btn").click();
    await createItemAEntered;

    await screen.rerender(
      <NavigatorWorkbenchDrawer
        open={true}
        leaderId="leader-b"
        leaderName="Leader B"
        projects={[{ id: "proj-1", title: "Core App" }]}
        isEn={true}
        onClose={() => {}}
      />,
    );
    await page.getByTestId("workbench-item-title-input").fill("Draft For B");
    await page.getByTestId("workbench-item-done-means-input").fill("Done For B");
    releaseCreateItemA?.();
    await new Promise((resolve) => setTimeout(resolve, 80));
    await expect.element(page.getByTestId("workbench-item-title-input")).toHaveValue("Draft For B");
    await expect.element(page.getByTestId("workbench-item-done-means-input")).toHaveValue("Done For B");
  } finally {
    await screen.unmount();
  }

  const threadA = "xtwork-leader-r10-bar-a";
  const threadB = "xtwork-leader-r10-bar-b";
  let overviewACalls = 0;
  let releaseLateOverviewA: (() => void) | null = null;
  let lateOverviewAEnteredResolve: (() => void) | null = null;
  const lateOverviewAEntered = new Promise<void>((resolve) => {
    lateOverviewAEnteredResolve = resolve;
  });

  const makeBarLeader = (id: string, name: string, pinnedThreadId: string): LeaderOverview["leader"] => ({
    id,
    name,
    role: `# ${name}`,
    avatar: "bot:v1:prism:#2563eb",
    status: "active",
    pinnedThreadId,
    awarenessScope: { kind: "projects", projectIds: ["proj-1"] },
    dispatchProjectIds: ["proj-1"],
    capabilityTier: "scoped_dispatch",
    imPolicy: DEFAULT_IM_DELEGATION_POLICY,
    pluginToolPolicy: { mode: "none" },
    isDefault: id === "leader-bar-a",
    createdAt: 1,
    updatedAt: 1,
  });
  const leaderBarA = makeBarLeader("leader-bar-a", "Bar Leader A", threadA);
  const leaderBarB = makeBarLeader("leader-bar-b", "Bar Leader B", threadB);

  const makeOverviewPayload = (leader: LeaderOverview["leader"]) => ({
    leader,
    bindings: [],
    connections: [],
    pausedPending: [],
    needsYou: {
      snapshotSequence: 1,
      needsYouCount: 0,
      runningCount: 0,
      completedCount: 0,
      failedCount: 0,
      pendingApprovalCount: 0,
      threads: [],
    },
    approvals: [],
    pluginApprovals: [],
    inquiries: [],
    crewBudget: {
      activeGlobal: 0,
      maxGlobal: 2,
      maxPerProject: 1,
      activeByProject: {},
      activeCrewIds: [],
      queuedCount: 0,
    },
    patrolsSummary: { totalCount: 0, enabledCount: 0, lastOutcome: null, tokensAvoidedTotal: 0 },
  });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const fullUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const urlObj = new URL(fullUrl, "http://localhost");
      const path = urlObj.pathname.replace(/^\/api\/xtwork\/im\//, "");
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

      if (path === "navigator/catalog") return json(sampleCatalog);
      if (path === "leaders") {
        return json({
          leaders: [leaderBarA, leaderBarB].map((leader) => ({
            leader,
            bindings: [],
            connections: [],
            needsYouCount: 0,
            runningCount: 0,
            pendingApprovalCount: 0,
            pausedPendingCount: 0,
            pendingInquiryCount: 0,
          })),
        });
      }
      if (path === "leaders/leader-bar-a/overview") {
        overviewACalls += 1;
        if (overviewACalls === 2) {
          lateOverviewAEnteredResolve?.();
          await new Promise<void>((resolve) => {
            releaseLateOverviewA = resolve;
          });
        }
        return json(makeOverviewPayload(leaderBarA));
      }
      if (path === "leaders/leader-bar-b/overview") {
        return json(makeOverviewPayload(leaderBarB));
      }
      if (path.endsWith("/items")) {
        return json({
          items: [],
          summary: {
            openCount: 0,
            inProgressCount: 0,
            waitingUserCount: 0,
            snoozedCount: 0,
            doneCount: 0,
            cancelledCount: 0,
            owedMailCount: 0,
          },
        });
      }
      if (path.endsWith("/crews")) return json({ crews: [] });
      if (path.endsWith("/patrols")) return json({ patrols: [], runsByPatrolId: {} });
      if (path === "squads") return json({ squads: [] });
      if (path === "leaders/leader-bar-a/home") {
        return json({
          home: {
            leaderId: "leader-bar-a",
            rootDir: "/tmp/bar-a",
            navigatorManifest: "# Bar A",
            soul: "# Bar A SOUL",
            soulSha256: "ba-1",
            crew: "# Bar A CREW",
            crewSha256: "ba-c1",
            privateMemory: "# Bar A MEM",
            privateMemorySha256: "ba-m1",
            privateNotes: [],
            groupScopes: [],
            skills: [],
          },
        });
      }
      if (path === "leaders/leader-bar-b/home") {
        return json({
          home: {
            leaderId: "leader-bar-b",
            rootDir: "/tmp/bar-b",
            navigatorManifest: "# Bar B",
            soul: "# Bar B SOUL",
            soulSha256: "bb-1",
            crew: "# Bar B CREW",
            crewSha256: "bb-c1",
            privateMemory: "# Bar B MEM",
            privateMemorySha256: "bb-m1",
            privateNotes: [],
            groupScopes: [],
            skills: [],
          },
        });
      }
      if (path === "leaders/leader-bar-a/home/write") {
        return json({ status: "written", sha256: "ba-2" });
      }
      return json({});
    }),
  );

  const barScreen = await render(
    <LeaderSupervisoryBar
      threadId={threadA}
      environmentId={EnvironmentId.make("local")}
      availableProjects={[{ id: "proj-1", title: "Core App" }]}
    />,
    { router: "/" },
  );
  try {
    await page.getByTestId("leader-workbench-button").click();
    await page.getByTestId("workbench-tab-home").click();
    await page.getByTestId("workbench-home-soul-input").fill("# Bar A Updated");
    await page.getByTestId("workbench-home-save-soul").click();
    await lateOverviewAEntered;

    await barScreen.rerender(
      <LeaderSupervisoryBar
        threadId={threadB}
        environmentId={EnvironmentId.make("local")}
        availableProjects={[{ id: "proj-1", title: "Core App" }]}
      />,
    );
    await expect.element(page.getByText("Bar Leader B")).toBeVisible();
    await page.getByTestId("leader-workbench-button").click();
    await page.getByTestId("workbench-tab-home").click();
    await expect.element(page.getByTestId("workbench-home-soul-input")).toHaveValue("# Bar B SOUL");
    await page.getByTestId("workbench-home-soul-input").fill("# Bar B Draft Keep");

    releaseLateOverviewA?.();
    await new Promise((resolve) => setTimeout(resolve, 80));
    await expect.element(page.getByTestId("navigator-workbench-drawer")).toBeVisible();
    await expect.element(page.getByTestId("workbench-home-soul-input")).toHaveValue("# Bar B Draft Keep");
  } finally {
    await barScreen.unmount();
  }
}, 25_000);

it("closes Round-11 UI races: switching leader resets Crew project, Patrol kind/interval, and Squad topology selects, and slow background poll does not overwrite newer manual overview refresh on same thread", async () => {
  stubDesktopBridge();

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const fullUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const urlObj = new URL(fullUrl, "http://localhost");
      const path = urlObj.pathname.replace(/^\/api\/xtwork\/im\//, "");
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

      if (path === "leaders") return json({ leaders: [] });
      if (path.endsWith("/items")) {
        return json({
          items: [],
          summary: {
            openCount: 0,
            inProgressCount: 0,
            waitingUserCount: 0,
            snoozedCount: 0,
            doneCount: 0,
            cancelledCount: 0,
            owedMailCount: 0,
          },
        });
      }
      if (path.endsWith("/crews")) return json({ crews: [] });
      if (path.endsWith("/patrols")) return json({ patrols: [], runsByPatrolId: {} });
      if (path === "squads") return json({ squads: [] });
      if (path.endsWith("/home")) {
        return json({
          home: {
            leaderId: "leader-x",
            rootDir: "/tmp/x",
            navigatorManifest: "# X",
            soul: "# SOUL",
            soulSha256: "s-1",
            crew: "# CREW",
            crewSha256: "c-1",
            privateMemory: "# MEM",
            privateMemorySha256: "m-1",
            privateNotes: [],
            groupScopes: [],
            skills: [],
          },
        });
      }
      return json({});
    }),
  );

  await page.viewport(900, 640);
  const drawerScreen = await render(
    <NavigatorWorkbenchDrawer
      open={true}
      leaderId="leader-a"
      leaderName="Leader A"
      projects={[
        { id: "proj-1", title: "Project One" },
        { id: "proj-2", title: "Project Two" },
      ]}
      isEn={true}
      onClose={() => {}}
    />,
    { router: "/" },
  );
  try {
    await page.getByTestId("workbench-tab-crew-patrols").click();
    await page.getByTestId("workbench-crew-project").selectOptions("proj-2");
    await page.getByTestId("workbench-patrol-kind-select").selectOptions("git_repo_health");
    await page.getByRole("spinbutton").fill("90");
    await expect.element(page.getByTestId("workbench-crew-project")).toHaveValue("proj-2");
    await expect.element(page.getByTestId("workbench-patrol-kind-select")).toHaveValue("git_repo_health");
    await expect.element(page.getByRole("spinbutton")).toHaveValue(90);

    await page.getByTestId("workbench-tab-squads").click();
    await page.getByTestId("workbench-squad-topology-select").selectOptions("bounded_handoff");
    await expect.element(page.getByTestId("workbench-squad-topology-select")).toHaveValue("bounded_handoff");

    await drawerScreen.rerender(
      <NavigatorWorkbenchDrawer
        open={true}
        leaderId="leader-b"
        leaderName="Leader B"
        projects={[
          { id: "proj-1", title: "Project One" },
          { id: "proj-2", title: "Project Two" },
        ]}
        isEn={true}
        onClose={() => {}}
      />,
    );
    await expect.element(page.getByTestId("workbench-squad-topology-select")).toHaveValue("hub_only");
    await page.getByTestId("workbench-tab-crew-patrols").click();
    await expect.element(page.getByTestId("workbench-crew-project")).toHaveValue("proj-1");
    await expect.element(page.getByTestId("workbench-patrol-kind-select")).toHaveValue("items_due");
    await expect.element(page.getByRole("spinbutton")).toHaveValue(30);
  } finally {
    await drawerScreen.unmount();
  }

  const threadSame = "xtwork-leader-r11-same";
  const sameLeader: LeaderOverview["leader"] = {
    id: "leader-r11-same",
    name: "Same Thread Leader",
    role: "# Same",
    avatar: "bot:v1:prism:#2563eb",
    status: "active",
    pinnedThreadId: threadSame,
    awarenessScope: { kind: "projects", projectIds: ["proj-1"] },
    dispatchProjectIds: ["proj-1"],
    capabilityTier: "scoped_dispatch",
    imPolicy: DEFAULT_IM_DELEGATION_POLICY,
    pluginToolPolicy: { mode: "none" },
    isDefault: true,
    createdAt: 1,
    updatedAt: 1,
  };
  let overviewCalls = 0;
  let releaseSlowPoll: (() => void) | null = null;
  let slowPollEnteredResolve: (() => void) | null = null;
  const slowPollEntered = new Promise<void>((resolve) => {
    slowPollEnteredResolve = resolve;
  });

  const makeOverview = (needsCount: number) => ({
    leader: sameLeader,
    bindings: [],
    connections: [],
    pausedPending: [],
    needsYou: {
      snapshotSequence: needsCount + 1,
      needsYouCount: needsCount,
      runningCount: 0,
      completedCount: 0,
      failedCount: 0,
      pendingApprovalCount: 0,
      threads: [],
    },
    approvals: [],
    pluginApprovals: [],
    inquiries: [],
    itemsSummary: {
      openCount: needsCount,
      inProgressCount: 0,
      waitingUserCount: 0,
      snoozedCount: 0,
      doneCount: 0,
      cancelledCount: 0,
      owedMailCount: needsCount,
    },
    crewBudget: {
      activeGlobal: 0,
      maxGlobal: 2,
      maxPerProject: 1,
      activeByProject: {},
      activeCrewIds: [],
      queuedCount: 0,
    },
    patrolsSummary: { totalCount: 0, enabledCount: 0, lastOutcome: null, tokensAvoidedTotal: 0 },
  });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const fullUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const urlObj = new URL(fullUrl, "http://localhost");
      const path = urlObj.pathname.replace(/^\/api\/xtwork\/im\//, "");
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

      if (path === "navigator/catalog") return json(sampleCatalog);
      if (path === "leaders") {
        return json({
          leaders: [
            {
              leader: sameLeader,
              bindings: [],
              connections: [],
              needsYouCount: 0,
              runningCount: 0,
              pendingApprovalCount: 0,
              pausedPendingCount: 0,
              pendingInquiryCount: 0,
            },
          ],
        });
      }
      if (path === "leaders/leader-r11-same/overview") {
        overviewCalls += 1;
        if (overviewCalls === 1) {
          return json(makeOverview(0));
        }
        if (overviewCalls === 2) {
          slowPollEnteredResolve?.();
          await new Promise<void>((resolve) => {
            releaseSlowPoll = resolve;
          });
          return json(makeOverview(0));
        }
        return json(makeOverview(3));
      }
      if (path.endsWith("/items")) {
        return json({
          items: [],
          summary: {
            openCount: 0,
            inProgressCount: 0,
            waitingUserCount: 0,
            snoozedCount: 0,
            doneCount: 0,
            cancelledCount: 0,
            owedMailCount: 0,
          },
        });
      }
      if (path.endsWith("/crews")) return json({ crews: [] });
      if (path.endsWith("/patrols")) return json({ patrols: [], runsByPatrolId: {} });
      if (path === "squads") return json({ squads: [] });
      if (path === "leaders/leader-r11-same/home") {
        return json({
          home: {
            leaderId: "leader-r11-same",
            rootDir: "/tmp/same",
            navigatorManifest: "# Same",
            soul: "# Same SOUL",
            soulSha256: "same-1",
            crew: "# Same CREW",
            crewSha256: "same-c1",
            privateMemory: "# Same MEM",
            privateMemorySha256: "same-m1",
            privateNotes: [],
            groupScopes: [],
            skills: [],
          },
        });
      }
      if (path === "leaders/leader-r11-same/home/write") {
        return json({ status: "written", sha256: "same-2" });
      }
      return json({});
    }),
  );

  const barScreen = await render(
    <LeaderSupervisoryBar
      threadId={threadSame}
      environmentId={EnvironmentId.make("local")}
      availableProjects={[{ id: "proj-1", title: "Core App" }]}
    />,
    { router: "/" },
  );
  try {
    await expect.element(page.getByText("Same Thread Leader")).toBeVisible();
    await page.getByTestId("leader-workbench-button").click();
    await page.getByTestId("workbench-tab-home").click();
    await slowPollEntered;

    await page.getByTestId("workbench-home-soul-input").fill("# Updated Soul Triggers Refresh");
    await page.getByTestId("workbench-home-save-soul").click();
    await expect.element(page.getByRole("button", { name: "Needs You (3)" })).toBeVisible();

    releaseSlowPoll?.();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await expect.element(page.getByRole("button", { name: "Needs You (3)" })).toBeVisible();
  } finally {
    await barScreen.unmount();
  }
}, 25_000);
