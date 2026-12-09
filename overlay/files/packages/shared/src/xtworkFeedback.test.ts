import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_FEEDBACK_API_URL,
  DEFAULT_FEEDBACK_REPOSITORY,
  MAX_FEEDBACK_BODY_LENGTH,
  MAX_FEEDBACK_TITLE_LENGTH,
  buildPrefilledGithubIssueUrl,
  computeBoardCounts,
  computeContributorBuckets,
  deriveAvatarColor,
  filterAndSortFeedbackItems,
  inferFeedbackCategoryFromText,
  isContributorRange,
  isFeedbackCategory,
  isFeedbackSort,
  isFeedbackStatus,
  isValidDiagnosticId,
  normalizeContributorKey,
  parseFeedbackBoardSnapshot,
  parseFeedbackItem,
  parseFeedbackSlashCommand,
  type FeedbackItem,
} from "./xtworkFeedback.ts";

const makeItem = (overrides: Partial<FeedbackItem> = {}): FeedbackItem => ({
  number: 101,
  title: "Default title",
  body: "Default body",
  category: "bug",
  status: "proposed",
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T12:00:00.000Z",
  author: {
    displayName: "Alice",
    avatarColor: "#b45309",
    isCompanyMember: false,
  },
  images: [],
  replyCount: 0,
  isMine: false,
  ...overrides,
});

describe("xtworkFeedback guards and helpers", () => {
  it("validates enum type guards and diagnostic IDs", () => {
    expect(isFeedbackStatus("proposed")).toBe(true);
    expect(isFeedbackStatus("resolved")).toBe(true);
    expect(isFeedbackStatus("open")).toBe(false);
    expect(isFeedbackStatus(null)).toBe(false);

    expect(isFeedbackCategory("bug")).toBe(true);
    expect(isFeedbackCategory("improvement")).toBe(true);
    expect(isFeedbackCategory("feature")).toBe(true);
    expect(isFeedbackCategory("question")).toBe(false);

    expect(isFeedbackSort("latest_activity")).toBe(true);
    expect(isFeedbackSort("newest")).toBe(true);
    expect(isFeedbackSort("most_replied")).toBe(true);
    expect(isFeedbackSort("oldest")).toBe(false);

    expect(isContributorRange("week")).toBe(true);
    expect(isContributorRange("month")).toBe(true);
    expect(isContributorRange("all")).toBe(true);
    expect(isContributorRange("year")).toBe(false);

    expect(isValidDiagnosticId("diag_1234")).toBe(true);
    expect(isValidDiagnosticId("a".repeat(64))).toBe(true);
    expect(isValidDiagnosticId("short77")).toBe(false);
    expect(isValidDiagnosticId("a".repeat(65))).toBe(false);
    expect(isValidDiagnosticId("diag/123456")).toBe(false);
    expect(isValidDiagnosticId(12345678)).toBe(false);
  });

  it("normalizes contributor keys and derives deterministic palette colors", () => {
    const palette = new Set([
      "#b45309",
      "#15803d",
      "#1d4ed8",
      "#9a3412",
      "#0f766e",
      "#a16207",
      "#86198f",
      "#334155",
      "#0369a1",
      "#4d7c0f",
    ]);

    expect(normalizeContributorKey("  Alice Chen  ")).toBe("alice chen");
    const color = deriveAvatarColor("Alice Chen");
    expect(palette.has(color)).toBe(true);
    expect(deriveAvatarColor("  alice chen ")).toBe(color);
    expect(palette.has(deriveAvatarColor(""))).toBe(true);
  });

  it("computes counts across all feedback statuses", () => {
    expect(computeBoardCounts([])).toEqual({
      proposed: 0,
      accepted: 0,
      resolved: 0,
      declined: 0,
    });

    const items = [
      makeItem({ number: 1, status: "proposed" }),
      makeItem({ number: 2, status: "proposed" }),
      makeItem({ number: 3, status: "accepted" }),
      makeItem({ number: 4, status: "resolved" }),
      makeItem({ number: 5, status: "declined" }),
      makeItem({ number: 6, status: "resolved" }),
    ];

    expect(computeBoardCounts(items)).toEqual({
      proposed: 2,
      accepted: 1,
      resolved: 2,
      declined: 1,
    });
  });
});

describe("computeContributorBuckets", () => {
  const nowMs = Date.parse("2026-12-02T12:00:00.000Z");

  it("buckets items into week, month, and all using createdAt and resolvedAt", () => {
    const items = [
      makeItem({
        number: 1,
        status: "resolved",
        createdAt: "2026-10-15T12:00:00.000Z",
        resolvedAt: "2026-12-01T12:00:00.000Z",
        author: { displayName: "Zara", avatarColor: "#b45309", isCompanyMember: false },
      }),
      makeItem({
        number: 2,
        status: "proposed",
        createdAt: "2026-11-30T12:00:00.000Z",
        author: { displayName: "Bob", avatarColor: "#15803d", isCompanyMember: false },
      }),
      makeItem({
        number: 3,
        status: "resolved",
        createdAt: "2026-11-20T12:00:00.000Z",
        resolvedAt: "2026-11-22T12:00:00.000Z",
        author: { displayName: "Alice", avatarColor: "#1d4ed8", isCompanyMember: true },
      }),
      makeItem({
        number: 4,
        status: "proposed",
        createdAt: "2026-11-18T12:00:00.000Z",
        author: { displayName: "alice", avatarColor: "#1d4ed8", isCompanyMember: true },
      }),
      makeItem({
        number: 5,
        status: "resolved",
        createdAt: "2026-10-01T12:00:00.000Z",
        resolvedAt: "2026-10-05T12:00:00.000Z",
        author: { displayName: "OldUser", avatarColor: "#0f766e", isCompanyMember: false },
      }),
    ];

    const buckets = computeContributorBuckets(items, nowMs);

    expect(buckets.week.resolvedTotal).toBe(1);
    expect(buckets.week.contributorTotal).toBe(2);
    expect(buckets.week.leaders.map((leader) => leader.key)).toEqual(["zara", "bob"]);
    expect(buckets.week.leaders[0]).toEqual({
      key: "zara",
      name: "Zara",
      avatarColor: "#b45309",
      resolvedCount: 1,
      totalCount: 1,
    });

    expect(buckets.month.resolvedTotal).toBe(2);
    expect(buckets.month.contributorTotal).toBe(3);
    expect(buckets.month.leaders.map((leader) => [leader.key, leader.resolvedCount, leader.totalCount])).toEqual([
      ["alice", 1, 2],
      ["zara", 1, 1],
      ["bob", 0, 1],
    ]);

    expect(buckets.all.resolvedTotal).toBe(3);
    expect(buckets.all.contributorTotal).toBe(4);
    expect(buckets.all.leaders.map((leader) => leader.key)).toEqual(["alice", "olduser", "zara", "bob"]);
  });

  it("caps leaders at 24 while preserving total distinct contributor count", () => {
    const items: FeedbackItem[] = [];
    for (let index = 1; index <= 28; index += 1) {
      const label = `User ${String(index).padStart(2, "0")}`;
      items.push(
        makeItem({
          number: index,
          status: index <= 5 ? "resolved" : "proposed",
          createdAt: "2026-12-01T12:00:00.000Z",
          author: {
            displayName: label,
            avatarColor: deriveAvatarColor(label),
            isCompanyMember: false,
          },
        }),
      );
    }

    const buckets = computeContributorBuckets(items, nowMs);
    expect(buckets.all.contributorTotal).toBe(28);
    expect(buckets.all.leaders).toHaveLength(24);
    expect(buckets.all.leaders.slice(0, 5).map((leader) => leader.name)).toEqual([
      "User 01",
      "User 02",
      "User 03",
      "User 04",
      "User 05",
    ]);
  });

  it("defaults nowMs to current wall-clock time when omitted", () => {
    const oldItem = makeItem({
      number: 99,
      status: "resolved",
      createdAt: "2020-01-01T00:00:00.000Z",
      resolvedAt: "2020-01-02T00:00:00.000Z",
    });

    const buckets = computeContributorBuckets([oldItem]);
    expect(buckets.week.contributorTotal).toBe(0);
    expect(buckets.month.contributorTotal).toBe(0);
    expect(buckets.all.contributorTotal).toBe(1);
    expect(buckets.all.resolvedTotal).toBe(1);
  });
});

describe("filterAndSortFeedbackItems", () => {
  const items: ReadonlyArray<FeedbackItem> = [
    makeItem({
      number: 481,
      title: "Sidebar flicker on resize",
      body: "Occurs when toggling preview pane",
      category: "bug",
      status: "resolved",
      createdAt: "2026-11-28T08:00:00.000Z",
      updatedAt: "2026-12-01T15:00:00.000Z",
      author: { displayName: "Lin Mei", avatarColor: "#b45309", isCompanyMember: true },
      maintainerNote: "Patched layout observer",
      maintainerName: "Kurt",
      resolvedVersion: "v0.2.4",
      replyCount: 3,
      isMine: true,
    }),
    makeItem({
      number: 4810,
      title: "Add keyboard shortcut for archive",
      body: "Pressing E should archive the thread",
      category: "feature",
      status: "accepted",
      createdAt: "2026-12-01T09:00:00.000Z",
      updatedAt: "2026-12-01T10:00:00.000Z",
      author: { displayName: "Chen Yu", avatarColor: "#15803d", isCompanyMember: false },
      replyCount: 8,
      isMine: false,
    }),
    makeItem({
      number: 482,
      title: "Faster startup sync",
      body: "Cold launch takes 4 seconds",
      category: "improvement",
      status: "proposed",
      createdAt: "2026-11-30T11:00:00.000Z",
      updatedAt: "2026-12-01T15:00:00.000Z",
      author: { displayName: "Lin Mei", avatarColor: "#b45309", isCompanyMember: true },
      replyCount: 1,
      isMine: false,
    }),
  ];

  it("matches #number, plain number, and case-insensitive text fields", () => {
    const byHash = filterAndSortFeedbackItems(items, {
      query: "#481",
      category: "all",
      contributorKey: null,
      sort: "latest_activity",
    });
    expect(byHash.map((item) => item.number)).toEqual([481]);

    const byPlainNumber = filterAndSortFeedbackItems(items, {
      query: "481",
      category: "all",
      contributorKey: null,
      sort: "latest_activity",
    });
    expect(byPlainNumber.map((item) => item.number)).toEqual([481]);

    const byMaintainerNote = filterAndSortFeedbackItems(items, {
      query: "LAYOUT OBSERVER",
      category: "all",
      contributorKey: null,
      sort: "latest_activity",
    });
    expect(byMaintainerNote.map((item) => item.number)).toEqual([481]);

    const byMaintainerName = filterAndSortFeedbackItems(items, {
      query: "kurt",
      category: "all",
      contributorKey: null,
      sort: "latest_activity",
    });
    expect(byMaintainerName.map((item) => item.number)).toEqual([481]);

    const byResolvedVersion = filterAndSortFeedbackItems(items, {
      query: "V0.2.4",
      category: "all",
      contributorKey: null,
      sort: "latest_activity",
    });
    expect(byResolvedVersion.map((item) => item.number)).toEqual([481]);

    const byAuthor = filterAndSortFeedbackItems(items, {
      query: "chen yu",
      category: "all",
      contributorKey: null,
      sort: "latest_activity",
    });
    expect(byAuthor.map((item) => item.number)).toEqual([4810]);
  });

  it("filters by category, mine, and contributorKey", () => {
    expect(
      filterAndSortFeedbackItems(items, {
        query: "",
        category: "mine",
        contributorKey: null,
        sort: "latest_activity",
      }).map((item) => item.number),
    ).toEqual([481]);

    expect(
      filterAndSortFeedbackItems(items, {
        query: "",
        category: "feature",
        contributorKey: null,
        sort: "latest_activity",
      }).map((item) => item.number),
    ).toEqual([4810]);

    expect(
      filterAndSortFeedbackItems(items, {
        query: "",
        category: "all",
        contributorKey: "  LIN MEI ",
        sort: "latest_activity",
      }).map((item) => item.number),
    ).toEqual([482, 481]);
  });

  it("sorts by latest_activity, newest, and most_replied without mutating input", () => {
    const snapshotOrder = items.map((item) => item.number);

    expect(
      filterAndSortFeedbackItems(items, {
        query: "",
        category: "all",
        contributorKey: null,
        sort: "latest_activity",
      }).map((item) => item.number),
    ).toEqual([482, 481, 4810]);

    expect(
      filterAndSortFeedbackItems(items, {
        query: "",
        category: "all",
        contributorKey: null,
        sort: "newest",
      }).map((item) => item.number),
    ).toEqual([4810, 482, 481]);

    expect(
      filterAndSortFeedbackItems(items, {
        query: "",
        category: "all",
        contributorKey: null,
        sort: "most_replied",
      }).map((item) => item.number),
    ).toEqual([4810, 481, 482]);

    expect(items.map((item) => item.number)).toEqual(snapshotOrder);
  });
});

describe("buildPrefilledGithubIssueUrl", () => {
  it("builds a GitHub new issue URL with encoded title, body, labels, and optional version", () => {
    const rawUrl = buildPrefilledGithubIssueUrl({
      repository: "oulkurt/Xtwork-v2-feedback",
      category: "bug",
      title: "  Crash on dark mode toggle  ",
      body: "Steps:\n1. Open settings\n2. Toggle theme",
      appVersion: "0.1.0-alpha.1",
    });

    const parsed = new URL(rawUrl);
    expect(parsed.origin).toBe("https://github.com");
    expect(parsed.pathname).toBe("/oulkurt/Xtwork-v2-feedback/issues/new");
    expect(parsed.searchParams.get("title")).toBe("Crash on dark mode toggle");
    expect(parsed.searchParams.get("body")).toBe(
      "Steps:\n1. Open settings\n2. Toggle theme\n\nApp Version: 0.1.0-alpha.1",
    );
    expect(parsed.searchParams.get("labels")).toBe("kind:bug,status:proposed");
  });

  it("falls back to default repository on invalid repository and enforces length limits", () => {
    const rawUrl = buildPrefilledGithubIssueUrl({
      repository: "invalid repo path/with/extra",
      category: "feature",
      title: "T".repeat(MAX_FEEDBACK_TITLE_LENGTH + 20),
      body: "B".repeat(MAX_FEEDBACK_BODY_LENGTH + 50),
    });

    const parsed = new URL(rawUrl);
    expect(parsed.pathname).toBe(`/${DEFAULT_FEEDBACK_REPOSITORY}/issues/new`);
    expect(parsed.searchParams.get("title")).toHaveLength(MAX_FEEDBACK_TITLE_LENGTH);
    expect(parsed.searchParams.get("body")).toHaveLength(MAX_FEEDBACK_BODY_LENGTH);
    expect(parsed.searchParams.get("labels")).toBe("kind:feature,status:proposed");
  });
});

describe("parseFeedbackItem and parseFeedbackBoardSnapshot", () => {
  const fallback = {
    endpointUrl: DEFAULT_FEEDBACK_API_URL,
    repository: DEFAULT_FEEDBACK_REPOSITORY,
  };

  const validRawItem = {
    number: 42,
    title: "Window loses focus after tray click",
    body: "Clicking the menu bar icon does not bring the window forward.",
    category: "bug",
    status: "resolved",
    createdAt: "2026-11-30T10:00:00.000Z",
    updatedAt: "2026-12-01T14:00:00.000Z",
    author: {
      displayName: "Mizu",
      avatarColor: "#0f766e",
      isCompanyMember: true,
      isCurrentUser: true,
    },
    maintainerNote: "Fixed window activation on macOS",
    maintainerName: "Kurt",
    resolvedVersion: "0.1.0-alpha.2",
    resolvedAt: "2026-12-01T14:00:00.000Z",
    signoff: {
      signedBy: "Kurt",
      signedAt: "2026-12-01T14:00:00.000Z",
      version: "0.1.0-alpha.2",
      ticketNumber: 42,
    },
    images: ["https://feedback.skykale.cn/images/img-1.png"],
    replyCount: 1,
    replies: [
      {
        id: "reply-1",
        body: "Verified fixed in alpha.2",
        authorName: "Kurt",
        isMaintainer: true,
        createdAt: "2026-12-01T14:00:00.000Z",
      },
    ],
    diagnosticId: "diag_abc12345",
    htmlUrl: "https://github.com/oulkurt/Xtwork-v2-feedback/issues/42",
    isMine: true,
  };

  it("parses a complete valid feedback snapshot", () => {
    const rawSnapshot = {
      source: "remote",
      endpointUrl: "https://feedback.skykale.cn",
      repository: "oulkurt/Xtwork-v2-feedback",
      items: [validRawItem],
      counts: {
        proposed: 0,
        accepted: 0,
        resolved: 1,
        declined: 0,
      },
      contributors: {
        week: {
          resolvedTotal: 1,
          contributorTotal: 1,
          leaders: [
            {
              key: "mizu",
              name: "Mizu",
              avatarColor: "#0f766e",
              resolvedCount: 1,
              totalCount: 1,
            },
          ],
        },
        month: {
          resolvedTotal: 1,
          contributorTotal: 1,
          leaders: [
            {
              key: "mizu",
              name: "Mizu",
              avatarColor: "#0f766e",
              resolvedCount: 1,
              totalCount: 1,
            },
          ],
        },
        all: {
          resolvedTotal: 1,
          contributorTotal: 1,
          leaders: [
            {
              key: "mizu",
              name: "Mizu",
              avatarColor: "#0f766e",
              resolvedCount: 1,
              totalCount: 1,
            },
          ],
        },
      },
      changelog: [
        {
          version: "0.1.0-alpha.2",
          publishedAt: "2026-12-01T16:00:00.000Z",
          title: "Alpha 2 fixes",
          highlights: ["Fixed window focus on macOS"],
          resolvedNumbers: [42],
          htmlUrl: "https://github.com/oulkurt/Xtwork-v2/releases/tag/v0.1.0-alpha.2",
        },
      ],
      syncedAt: "2026-12-02T00:00:00.000Z",
      warning: "Partial sync",
    };

    const parsed = parseFeedbackBoardSnapshot(rawSnapshot, fallback);
    expect(parsed).toEqual(rawSnapshot);
  });

  it("fills fallback endpoint, repository, counts, contributors, and changelog when omitted", () => {
    const parsed = parseFeedbackBoardSnapshot(
      {
        items: [validRawItem],
        syncedAt: "2026-12-02T00:00:00.000Z",
      },
      fallback,
    );

    expect(parsed).not.toBeNull();
    expect(parsed?.source).toBe("remote");
    expect(parsed?.endpointUrl).toBe(DEFAULT_FEEDBACK_API_URL);
    expect(parsed?.repository).toBe(DEFAULT_FEEDBACK_REPOSITORY);
    expect(parsed?.counts).toEqual({
      proposed: 0,
      accepted: 0,
      resolved: 1,
      declined: 0,
    });
    expect(parsed?.contributors.week.resolvedTotal).toBe(1);
    expect(parsed?.contributors.week.leaders[0]?.key).toBe("mizu");
    expect(parsed?.changelog).toEqual([]);
  });

  it("rejects invalid items and snapshot shapes", () => {
    expect(parseFeedbackItem(null)).toBeNull();
    expect(parseFeedbackItem({ ...validRawItem, status: "open" })).toBeNull();
    expect(parseFeedbackItem({ ...validRawItem, category: "unknown" })).toBeNull();
    expect(parseFeedbackItem({ ...validRawItem, number: 0 })).toBeNull();
    expect(parseFeedbackItem({ ...validRawItem, diagnosticId: "bad" })).toBeNull();
    expect(parseFeedbackItem({ ...validRawItem, htmlUrl: "javascript:alert(1)" })).toBeNull();
    expect(parseFeedbackItem({ ...validRawItem, replyCount: -1 })).toBeNull();
    expect(
      parseFeedbackItem({
        ...validRawItem,
        signoff: { signedBy: "Kurt", signedAt: "2026-12-01", version: "1.0", ticketNumber: 0 },
      }),
    ).toBeNull();
    expect(
      parseFeedbackItem({
        ...validRawItem,
        replies: [{ id: "r1", body: "ok", authorName: "", isMaintainer: true, createdAt: "2026" }],
      }),
    ).toBeNull();

    expect(parseFeedbackBoardSnapshot(null, fallback)).toBeNull();
    expect(parseFeedbackBoardSnapshot([], fallback)).toBeNull();
    expect(
      parseFeedbackBoardSnapshot({ items: "not-an-array", syncedAt: "2026-12-02T00:00:00.000Z" }, fallback),
    ).toBeNull();
    expect(
      parseFeedbackBoardSnapshot({ items: [validRawItem], syncedAt: "" }, fallback),
    ).toBeNull();
    expect(
      parseFeedbackBoardSnapshot(
        { source: "unknown", items: [validRawItem], syncedAt: "2026-12-02T00:00:00.000Z" },
        fallback,
      ),
    ).toBeNull();
    expect(
      parseFeedbackBoardSnapshot(
        {
          items: [{ ...validRawItem, status: "invalid" }],
          syncedAt: "2026-12-02T00:00:00.000Z",
        },
        fallback,
      ),
    ).toBeNull();
    expect(
      parseFeedbackBoardSnapshot(
        {
          items: [validRawItem],
          syncedAt: "2026-12-02T00:00:00.000Z",
          counts: { proposed: 0, accepted: 0, resolved: -1, declined: 0 },
        },
        fallback,
      ),
    ).toBeNull();
    expect(
      parseFeedbackBoardSnapshot(
        {
          items: [validRawItem],
          syncedAt: "2026-12-02T00:00:00.000Z",
          contributors: { week: { resolvedTotal: 0, contributorTotal: 0, leaders: [] } },
        },
        fallback,
      ),
    ).toBeNull();
    expect(
      parseFeedbackBoardSnapshot(
        {
          items: [validRawItem],
          syncedAt: "2026-12-02T00:00:00.000Z",
          changelog: [
            {
              version: "0.1.0",
              publishedAt: "2026-12-01T00:00:00.000Z",
              title: "Release",
              highlights: ["Fix"],
              resolvedNumbers: [0],
            },
          ],
        },
        fallback,
      ),
    ).toBeNull();
  });
});

describe("parseFeedbackSlashCommand", () => {
  it("parses bare /feedback and /fd commands case-insensitively", () => {
    expect(parseFeedbackSlashCommand("/feedback")).toEqual({
      command: "feedback",
      explicitCategory: false,
      content: "",
      rawContent: "",
    });
    expect(parseFeedbackSlashCommand("  /FD   ")).toEqual({
      command: "fd",
      explicitCategory: false,
      content: "",
      rawContent: "",
    });
  });

  it("extracts explicit category prefixes in English and Chinese with spaces or colons", () => {
    expect(parseFeedbackSlashCommand("/fd bug 打包后启动白屏")).toEqual({
      command: "fd",
      category: "bug",
      explicitCategory: true,
      content: "打包后启动白屏",
      rawContent: "bug 打包后启动白屏",
    });
    expect(parseFeedbackSlashCommand("/feedback 缺陷：切换页签闪烁")).toEqual({
      command: "feedback",
      category: "bug",
      explicitCategory: true,
      content: "切换页签闪烁",
      rawContent: "缺陷：切换页签闪烁",
    });
    expect(parseFeedbackSlashCommand("/fd feature: 支持导出 Markdown")).toEqual({
      command: "fd",
      category: "feature",
      explicitCategory: true,
      content: "支持导出 Markdown",
      rawContent: "feature: 支持导出 Markdown",
    });
    expect(parseFeedbackSlashCommand("/fd 新功能 增加全局快捷键")).toEqual({
      command: "fd",
      category: "feature",
      explicitCategory: true,
      content: "增加全局快捷键",
      rawContent: "新功能 增加全局快捷键",
    });
    expect(parseFeedbackSlashCommand("/fd 建议：侧边栏宽度可调")).toEqual({
      command: "fd",
      category: "improvement",
      explicitCategory: true,
      content: "侧边栏宽度可调",
      rawContent: "建议：侧边栏宽度可调",
    });
    expect(parseFeedbackSlashCommand("/fd bug")).toEqual({
      command: "fd",
      category: "bug",
      explicitCategory: true,
      content: "",
      rawContent: "bug",
    });
  });

  it("supports colon after slash command, multiline text, and preserves natural sentences", () => {
    expect(parseFeedbackSlashCommand("/fd: 按钮点击没反应")).toEqual({
      command: "fd",
      category: "bug",
      explicitCategory: false,
      content: "按钮点击没反应",
      rawContent: "按钮点击没反应",
    });
    expect(parseFeedbackSlashCommand("/feedback：希望支持自定义主题")).toEqual({
      command: "feedback",
      category: "feature",
      explicitCategory: false,
      content: "希望支持自定义主题",
      rawContent: "希望支持自定义主题",
    });
    expect(parseFeedbackSlashCommand("/fd 问题在于切页会卡顿")).toEqual({
      command: "fd",
      category: "improvement",
      explicitCategory: false,
      content: "问题在于切页会卡顿",
      rawContent: "问题在于切页会卡顿",
    });
    expect(parseFeedbackSlashCommand("/fd 第一行标题\n第二行详细复现")).toEqual({
      command: "fd",
      category: "improvement",
      explicitCategory: false,
      content: "第一行标题\n第二行详细复现",
      rawContent: "第一行标题\n第二行详细复现",
    });
  });

  it("infers categories from content signals and rejects non-command inputs", () => {
    expect(inferFeedbackCategoryFromText("打开设置直接报错崩溃")).toBe("bug");
    expect(inferFeedbackCategoryFromText("App crashes when switching models")).toBe("bug");
    expect(inferFeedbackCategoryFromText("能否支持批量导出聊天记录")).toBe("feature");
    expect(inferFeedbackCategoryFromText("意见箱按钮位置可以更显眼")).toBe("improvement");

    expect(parseFeedbackSlashCommand("")).toBeNull();
    expect(parseFeedbackSlashCommand("/fdisk /dev/sda")).toBeNull();
    expect(parseFeedbackSlashCommand("/fd/logs")).toBeNull();
    expect(parseFeedbackSlashCommand("/feedback2 test")).toBeNull();
    expect(parseFeedbackSlashCommand("请帮我看看 /fd 的实现")).toBeNull();
  });
});
