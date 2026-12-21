import "~/index.css";
import {
  computeBoardCounts,
  computeContributorBuckets,
  type FeedbackBoardSnapshot,
  type FeedbackBootstrapResponse,
  type FeedbackDraft,
  type FeedbackIdentityState,
  type FeedbackItem,
  type FeedbackRecentThread,
  type FeedbackReply,
  type SessionDiagnosticPreview,
} from "@t3tools/shared/xtworkFeedback";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { splitFeedbackContent } from "./FeedbackComposerDialog";
import { XtworkFeedbackBoard } from "./XtworkFeedbackBoard";

vi.mock("../../environments/primary/desktopAuth", () => ({
  readDesktopPrimaryBearerToken: async () => "test-feedback-bearer",
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const FIXED_NOW = "2026-12-02T10:00:00.000Z";
const FIXED_NOW_MS = Date.parse(FIXED_NOW);

const BASE_IDENTITY: FeedbackIdentityState = {
  installId: "install-test-001",
  nickname: "Richard",
  companyMemberName: "Richard Lin",
  effectiveName: "Richard Lin",
  endpointUrl: "https://feedback.skykale.cn",
  repository: "oulkurt/Xtwork-v2-feedback",
};

const BASE_THREADS: ReadonlyArray<FeedbackRecentThread> = [
  {
    threadId: "thread-err-101",
    title: "Claude 模型加载报错排查",
    provider: "小瞳",
    updatedAt: "2026-12-02T09:40:00.000Z",
    hasError: true,
  },
  {
    threadId: "thread-normal-202",
    title: "整理季度汇报大纲",
    provider: "小瞳",
    updatedAt: "2026-12-01T15:20:00.000Z",
    hasError: false,
  },
];

const SAMPLE_ITEMS: ReadonlyArray<FeedbackItem> = [
  {
    number: 512,
    title: "会话界面点击模型后无法加载具体模型列表",
    body: "打开设置后切换到模型渠道，返回对话页点击模型下拉框无响应。",
    category: "bug",
    status: "proposed",
    createdAt: "2026-12-02T09:20:00.000Z",
    updatedAt: "2026-12-02T09:30:00.000Z",
    author: {
      displayName: "drinkwatermore",
      avatarColor: "#b45309",
      isCompanyMember: false,
    },
    images: [],
    replyCount: 1,
    diagnosticId: "diag_512abcde",
    htmlUrl: "https://github.com/oulkurt/Xtwork-v2-feedback/issues/512",
    isMine: false,
  },
  {
    number: 332,
    title: "给终端加上命令行智能提示与历史联想",
    body: "输入命令时希望能根据记忆给出完整命令行提示。",
    category: "feature",
    status: "accepted",
    createdAt: "2026-11-26T08:00:00.000Z",
    updatedAt: "2026-11-28T11:00:00.000Z",
    author: {
      displayName: "AeroSheep",
      avatarColor: "#15803d",
      isCompanyMember: false,
    },
    maintainerNote: "正在优化对各个 harness 的完全适配，近期完成。",
    maintainerName: "logic logic",
    images: [],
    replyCount: 2,
    htmlUrl: "https://github.com/oulkurt/Xtwork-v2-feedback/issues/332",
    isMine: false,
  },
  {
    number: 481,
    title: "Meta 的 muse-spark 模型价格缺失显示未定价",
    body: "费用面板里显示未定价，影响月度成本估算。",
    category: "bug",
    status: "resolved",
    createdAt: "2026-12-01T18:00:00.000Z",
    updatedAt: "2026-12-02T06:00:00.000Z",
    author: {
      displayName: "Richard Lin",
      avatarColor: "#1d4ed8",
      isCompanyMember: true,
      isCurrentUser: true,
    },
    maintainerNote: "1.0.20 已补充：已补齐 Meta Muse Spark 模型定价，不再显示未定价。",
    maintainerName: "赵纯想",
    resolvedVersion: "v1.0.20",
    resolvedAt: "2026-12-02T06:00:00.000Z",
    images: [],
    replyCount: 1,
    htmlUrl: "https://github.com/oulkurt/Xtwork-v2-feedback/issues/481",
    isMine: true,
  },
  {
    number: 410,
    title: "暗色主题下侧边栏分组标题对比度偏低",
    body: "在低亮度显示器上看不清二级分组名称。",
    category: "improvement",
    status: "resolved",
    createdAt: "2026-10-15T10:00:00.000Z",
    updatedAt: "2026-10-18T12:00:00.000Z",
    author: {
      displayName: "花海",
      avatarColor: "#0f766e",
      isCompanyMember: false,
    },
    maintainerNote: "1.0.15 已提升暗色主题次级文字对比度。",
    maintainerName: "赵纯想",
    resolvedVersion: "v1.0.15",
    resolvedAt: "2026-10-18T12:00:00.000Z",
    signoff: {
      signedBy: "花海",
      signedAt: "2026-10-19T08:00:00.000Z",
      version: "v1.0.15",
      ticketNumber: 410,
    },
    images: [],
    replyCount: 0,
    isMine: false,
  },
  {
    number: 493,
    title: "mac 的 command+W 关闭窗口行为确认",
    body: "按 command+W 会关闭当前会话卡而不是退出软件。",
    category: "improvement",
    status: "declined",
    createdAt: "2026-11-18T09:00:00.000Z",
    updatedAt: "2026-11-19T14:00:00.000Z",
    author: {
      displayName: "青盐",
      avatarColor: "#334155",
      isCompanyMember: false,
    },
    maintainerNote: "这是 macOS 通用快捷键设计而非故障，退出整个应用请使用 ⌘Q。",
    maintainerName: "赵纯想",
    images: [],
    replyCount: 0,
    isMine: false,
  },
];

function makeBoard(overrides: Partial<FeedbackBoardSnapshot> = {}): FeedbackBoardSnapshot {
  const items = overrides.items ?? SAMPLE_ITEMS;
  return {
    source: "remote",
    endpointUrl: "https://feedback.skykale.cn",
    repository: "oulkurt/Xtwork-v2-feedback",
    items,
    counts: computeBoardCounts(items),
    contributors: computeContributorBuckets(items, FIXED_NOW_MS),
    changelog: [
      {
        version: "v1.0.20",
        publishedAt: "2026-12-02T07:00:00.000Z",
        title: "模型定价与对话稳定性改进",
        highlights: [
          "补齐 Meta Muse Spark 模型定价信息",
          "修复暗色主题侧边栏文字对比度",
        ],
        resolvedNumbers: [481, 410],
        htmlUrl: "https://github.com/oulkurt/Xtwork-v2-feedback/releases/tag/v1.0.20",
      },
    ],
    syncedAt: FIXED_NOW,
    ...overrides,
  };
}

function makeBootstrap(overrides: Partial<FeedbackBootstrapResponse> = {}): FeedbackBootstrapResponse {
  return {
    identity: BASE_IDENTITY,
    board: makeBoard(),
    recentThreads: BASE_THREADS,
    drafts: [],
    ...overrides,
  };
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function parseFeedbackPath(input: RequestInfo | URL): { pathname: string; search: string } {
  const url =
    typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const parsed = new URL(url, "http://localhost");
  return {
    pathname: parsed.pathname.replace(/^\/api\/xtwork\/feedback\//, ""),
    search: parsed.search,
  };
}

it("renders 4 Kanban columns, switches contributor ranges, filters by contributor, search, category, and toggles list view", async () => {
  const bootstrap = makeBootstrap();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const { pathname } = parseFeedbackPath(input);
      if (pathname === "bootstrap") return jsonResponse(bootstrap);
      if (pathname === "board") return jsonResponse(bootstrap.board);
      return jsonResponse({ error: "not found" }, 404);
    }),
  );

  await page.viewport(1440, 960);
  await using _screen = await render(<XtworkFeedbackBoard />, {
    router: "/settings/feedback",
  });

  await expect.element(page.getByTestId("xtwork-feedback-board")).toBeVisible();
  await expect.element(page.getByTestId("feedback-column-proposed")).toBeVisible();
  await expect.element(page.getByTestId("feedback-column-accepted")).toBeVisible();
  await expect.element(page.getByTestId("feedback-column-resolved")).toBeVisible();
  await expect.element(page.getByTestId("feedback-column-declined")).toBeVisible();

  await expect.element(page.getByTestId("feedback-column-count-proposed")).toHaveTextContent("1");
  await expect.element(page.getByTestId("feedback-column-count-accepted")).toHaveTextContent("1");
  await expect.element(page.getByTestId("feedback-column-count-resolved")).toHaveTextContent("2");
  await expect.element(page.getByTestId("feedback-column-count-declined")).toHaveTextContent("1");

  await expect.element(page.getByTestId("feedback-contributors-summary")).toHaveTextContent(
    "2 条已解决 · 5 位贡献者",
  );

  await page.getByTestId("feedback-range-week").click();
  await expect.element(page.getByTestId("feedback-contributors-summary")).toHaveTextContent(
    "1 条已解决 · 3 位贡献者",
  );

  await page.getByTestId("feedback-range-month").click();
  await expect.element(page.getByTestId("feedback-contributors-summary")).toHaveTextContent(
    "1 条已解决 · 4 位贡献者",
  );

  await page.getByTestId("feedback-range-all").click();
  await page.getByTestId("feedback-contributor-richard lin").click();
  await expect.element(page.getByTestId("feedback-card-481")).toBeVisible();
  await expect.element(page.getByTestId("feedback-card-512")).not.toBeInTheDocument();
  await page.getByTestId("feedback-clear-contributor").click();
  await expect.element(page.getByTestId("feedback-card-512")).toBeVisible();

  await page.getByTestId("feedback-search-input").fill("#332");
  await expect.element(page.getByTestId("feedback-card-332")).toBeVisible();
  await expect.element(page.getByTestId("feedback-card-512")).not.toBeInTheDocument();

  await page.getByTestId("feedback-search-clear").click();
  await page.getByTestId("feedback-search-input").fill("价格缺失");
  await expect.element(page.getByTestId("feedback-card-481")).toBeVisible();
  await expect.element(page.getByTestId("feedback-card-332")).not.toBeInTheDocument();

  await page.getByTestId("feedback-search-clear").click();
  await page.getByTestId("feedback-filter-bug").click();
  await expect.element(page.getByTestId("feedback-card-512")).toBeVisible();
  await expect.element(page.getByTestId("feedback-card-481")).toBeVisible();
  await expect.element(page.getByTestId("feedback-card-332")).not.toBeInTheDocument();

  await page.getByTestId("feedback-filter-mine").click();
  await expect.element(page.getByTestId("feedback-card-481")).toBeVisible();
  await expect.element(page.getByTestId("feedback-card-512")).not.toBeInTheDocument();

  await page.getByTestId("feedback-filter-all").click();
  await page.getByTestId("feedback-view-list").click();
  await expect.element(page.getByTestId("feedback-list-view")).toBeVisible();
  await expect.element(page.getByTestId("feedback-list-row-481")).toBeVisible();
  await expect.element(page.getByTestId("feedback-list-row-512")).toBeVisible();

  await page.getByTestId("feedback-view-kanban").click();
  await expect.element(page.getByTestId("feedback-kanban-view")).toBeVisible();
});

it("signs off a resolved own item via /api/xtwork/feedback/signoff and reveals the barcode FeedbackSignoffStamp", async () => {
  const bootstrap = makeBootstrap();
  const signoffRequests: Array<Record<string, unknown>> = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = parseFeedbackPath(input);
      if (pathname === "bootstrap") return jsonResponse(bootstrap);
      if (pathname === "signoff" && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        signoffRequests.push(body);
        const target = SAMPLE_ITEMS.find((entry) => entry.number === 481)!;
        const signoff = {
          signedBy: String(body.signedBy ?? "Richard Lin"),
          signedAt: "2026-12-02T10:05:00.000Z",
          version: target.resolvedVersion ?? "v1.0.20",
          ticketNumber: 481,
        };
        return jsonResponse({
          signoff,
          item: {
            ...target,
            signoff,
          },
        });
      }
      return jsonResponse({ error: "not found" }, 404);
    }),
  );

  await page.viewport(1440, 960);
  await using _screen = await render(<XtworkFeedbackBoard />, {
    router: "/settings/feedback",
  });

  const signoffButton = page.getByTestId("feedback-signoff-btn-481");
  await expect.element(signoffButton).toBeVisible();
  await signoffButton.click();

  await vi.waitFor(() => {
    expect(signoffRequests).toHaveLength(1);
  });
  expect(signoffRequests[0]?.number).toBe(481);

  const stamp = page.getByTestId("feedback-signoff-stamp-481");
  await expect.element(stamp).toBeVisible();
  await expect.element(stamp).toHaveAttribute("data-just-signed", "true");
  await expect.element(stamp.getByText("#481 · v1.0.20 · 已解决")).toBeVisible();
  await expect.element(stamp.getByText("Richard Lin")).toBeVisible();
  expect(stamp.element().querySelectorAll("svg rect").length).toBeGreaterThan(20);
  await expect.element(signoffButton).not.toBeInTheDocument();

  await vi.waitFor(
    () => {
      expect(stamp.element().getAttribute("data-just-signed")).toBeNull();
    },
    { timeout: 1500 },
  );
  await page.getByTestId("feedback-view-list").click();
  await page.getByTestId("feedback-view-kanban").click();
  expect(page.getByTestId("feedback-signoff-stamp-481").element().getAttribute("data-just-signed")).toBeNull();
});

it("opens item detail dialog, loads replies, posts a new reply, and supports jumping from changelog ticket pill", async () => {
  const bootstrap = makeBootstrap();
  let repliesFor481: FeedbackReply[] = [
    {
      id: "rep-1",
      body: "已核实定价表，将在 v1.0.20 修复。",
      authorName: "赵纯想",
      isMaintainer: true,
      createdAt: "2026-12-02T05:30:00.000Z",
    },
  ];
  const postedReplies: Array<Record<string, unknown>> = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = parseFeedbackPath(input);
      if (pathname === "bootstrap") return jsonResponse(bootstrap);
      if (pathname === "items/481") {
        const base = SAMPLE_ITEMS.find((entry) => entry.number === 481)!;
        return jsonResponse({
          item: {
            ...base,
            replyCount: repliesFor481.length,
            replies: repliesFor481,
          },
        });
      }
      if (pathname === "reply" && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        postedReplies.push(body);
        const createdReply: FeedbackReply = {
          id: "rep-2",
          body: String(body.body ?? ""),
          authorName: "Richard Lin",
          isMaintainer: false,
          createdAt: "2026-12-02T10:10:00.000Z",
        };
        repliesFor481 = [...repliesFor481, createdReply];
        const base = SAMPLE_ITEMS.find((entry) => entry.number === 481)!;
        return jsonResponse({
          reply: createdReply,
          item: {
            ...base,
            replyCount: repliesFor481.length,
            replies: repliesFor481,
          },
        });
      }
      return jsonResponse({ error: "not found" }, 404);
    }),
  );

  await page.viewport(1440, 960);
  await using _screen = await render(<XtworkFeedbackBoard />, {
    router: "/settings/feedback",
  });

  await page.getByTestId("feedback-changelog-btn").click();
  await expect.element(page.getByTestId("feedback-changelog-dialog")).toBeVisible();
  await expect.element(page.getByTestId("feedback-changelog-v1.0.20")).toBeVisible();
  await page.getByTestId("feedback-changelog-ticket-481").click();

  await expect.element(page.getByTestId("feedback-detail-dialog")).toBeVisible();
  await expect.element(page.getByTestId("feedback-reply-rep-1")).toBeVisible();
  await expect.element(page.getByText("维护者")).toBeVisible();

  await page.getByLabelText("回复内容").fill("升级到 v1.0.20 后已经显示正确价格了！");
  await page.getByTestId("feedback-reply-submit").click();

  await vi.waitFor(() => {
    expect(postedReplies).toHaveLength(1);
  });
  expect(postedReplies[0]).toEqual({
    number: 481,
    body: "升级到 v1.0.20 后已经显示正确价格了！",
  });
  await expect.element(page.getByTestId("feedback-reply-rep-2")).toBeVisible();
  await expect.element(page.getByText("升级到 v1.0.20 后已经显示正确价格了！")).toBeVisible();
});

it("defaults diagnostic opt-in off for fromError intent, submits attachSession false unless toggled, and previews logs-only default when enabled", async () => {
  const bootstrap = makeBootstrap();
  const submitRequests: Array<Record<string, unknown>> = [];
  const previewRequests: Array<Record<string, unknown>> = [];
  let nextNumber = 513;

  const mockPreview: SessionDiagnosticPreview = {
    threadId: "thread-err-101",
    threadTitle: "Claude 模型加载报错排查",
    provider: "小瞳",
    model: "claude-sonnet-4-6",
    messageCount: 6,
    turnItemCount: 4,
    piSessionFound: true,
    logLineCount: 42,
    totalBytes: 18432,
    redactedCount: 7,
    includeConversationText: false,
    files: [
      {
        name: "summary.json",
        bytes: 1200,
        preview: '{"threadId":"thread-err-101","apiKey":"[REDACTED]"}',
      },
      {
        name: "errors.log",
        bytes: 4200,
        preview: "2026-12-02 ERROR Provider connection timeout",
      },
    ],
  };

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = parseFeedbackPath(input);
      if (pathname === "bootstrap") return jsonResponse(bootstrap);
      if (pathname === "diagnostic/preview" && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        previewRequests.push(body);
        return jsonResponse({
          ...mockPreview,
          includeConversationText: Boolean(body.includeConversationText),
        });
      }
      if (pathname === "submit" && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        const submittedTitle = typeof body.title === "string" ? body.title.trim() : "";
        const submittedBody = typeof body.body === "string" ? body.body.trim() : "";
        if (!submittedTitle || !submittedBody) {
          return jsonResponse({ error: "标题和反馈内容均不能为空。" }, 400);
        }
        submitRequests.push(body);
        const currentNumber = nextNumber;
        nextNumber += 1;
        const created: FeedbackItem = {
          number: currentNumber,
          title: submittedTitle,
          body: submittedBody,
          category: "bug",
          status: "proposed",
          createdAt: "2026-12-02T10:15:00.000Z",
          updatedAt: "2026-12-02T10:15:00.000Z",
          author: {
            displayName: "Richard Lin",
            avatarColor: "#1d4ed8",
            isCompanyMember: true,
            isCurrentUser: true,
          },
          images: [],
          replyCount: 0,
          ...(body.attachSession === true ? { diagnosticId: `diag_${currentNumber}xyz99` } : {}),
          isMine: true,
        };
        return jsonResponse({
          item: created,
          ...(body.attachSession === true
            ? { diagnosticId: `diag_${currentNumber}xyz99`, diagnosticBytes: 18432 }
            : {}),
        });
      }
      return jsonResponse({ error: "not found" }, 404);
    }),
  );

  await page.viewport(1440, 960);
  await using _screen = await render(
    <XtworkFeedbackBoard
      initialIntent={{
        compose: true,
        threadId: "thread-err-101",
        fromError: true,
      }}
    />,
    { router: "/settings/feedback" },
  );

  await expect.element(page.getByTestId("feedback-composer-dialog")).toBeVisible();
  await expect.element(page.getByTestId("feedback-compose-category-bug")).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await expect.element(page.getByTestId("feedback-error-context-hint")).toBeVisible();
  await expect.element(page.getByTestId("feedback-content-input")).toHaveValue("");
  await expect
    .element(page.getByTestId("feedback-attach-session-switch"))
    .toHaveAttribute("aria-checked", "false");
  await expect.element(page.getByTestId("feedback-diagnostic-card")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("feedback-compose-submit")).toBeDisabled();

  await page.getByTestId("feedback-content-input").fill("未勾选诊断包的异常反馈\n\n手动描述异常现象");
  await expect.element(page.getByTestId("feedback-compose-submit")).toBeEnabled();
  await page.getByTestId("feedback-compose-submit").click();

  await vi.waitFor(() => {
    expect(submitRequests).toHaveLength(1);
  });
  expect(submitRequests[0]?.title).toBe("未勾选诊断包的异常反馈");
  expect(submitRequests[0]?.body).toBe("手动描述异常现象");
  expect(submitRequests[0]?.attachSession).toBe(false);
  expect(submitRequests[0]?.threadId).toBeUndefined();
  await expect.element(page.getByTestId("feedback-card-513")).toBeVisible();

  await page.getByTestId("feedback-compose-btn").click();
  await expect.element(page.getByTestId("feedback-composer-dialog")).toBeVisible();
  await page.getByTestId("feedback-compose-category-bug").click();
  await page.getByTestId("feedback-attach-session-switch").click();
  await expect.element(page.getByTestId("feedback-diagnostic-card")).toBeVisible();
  await expect
    .element(page.getByTestId("feedback-privacy-logs-only"))
    .toHaveAttribute("aria-checked", "true");

  await page.getByTestId("feedback-diagnostic-preview-toggle").click();
  await vi.waitFor(() => {
    expect(previewRequests).toHaveLength(1);
  });
  expect(previewRequests[0]?.includeConversationText).toBe(false);
  await expect.element(page.getByTestId("feedback-redacted-badge")).toHaveTextContent(
    "已自动脱敏 7 处敏感信息，30 天后自动销毁",
  );
  await page.getByRole("button", { name: /summary\.json/ }).click();
  await expect.element(page.getByText(/\[REDACTED\]/)).toBeVisible();

  const contentInput = page.getByTestId("feedback-content-input");
  await contentInput.fill("对话调用模型偶发 502 超时");
  await userEvent.keyboard("{Meta>}{Enter}{/Meta}");

  await vi.waitFor(() => {
    expect(submitRequests).toHaveLength(2);
  });
  expect(submitRequests[1]?.title).toBe("对话调用模型偶发 502 超时");
  expect(submitRequests[1]?.body).toBe("对话调用模型偶发 502 超时");
  expect(submitRequests[1]?.threadId).toBe("thread-err-101");
  expect(submitRequests[1]?.attachSession).toBe(true);
  expect(submitRequests[1]?.includeConversationText).toBe(false);

  const createdShortCard = page.getByTestId("feedback-card-514");
  await expect.element(createdShortCard).toBeVisible();
  expect(createdShortCard.element().querySelectorAll("p")).toHaveLength(0);
  await expect.element(page.getByTestId("feedback-column-count-proposed")).toHaveTextContent("3");
});

it("loads a server draft via draftId intent and allows fallback to prefilled GitHub issue URL when offline", async () => {
  const bootstrap = makeBootstrap({
    board: makeBoard({
      source: "local-fallback",
      warning: "无法连接到意见箱服务，当前展示本地缓存数据。",
    }),
  });
  const openSpy = vi.fn((_url?: string | URL, _target?: string, _features?: string) => null);
  vi.stubGlobal("open", openSpy);

  const serverDraft: FeedbackDraft = {
    draftId: "draft-agent-77",
    category: "feature",
    title: "支持看板一键导出 Markdown 周报",
    body: "希望按周期导出已解决的意见清单。",
    threadId: "thread-normal-202",
    attachSession: false,
    includeConversationText: false,
    createdAt: "2026-12-02T09:50:00.000Z",
    source: "agent",
  };

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const { pathname } = parseFeedbackPath(input);
      if (pathname === "bootstrap") return jsonResponse(bootstrap);
      if (pathname === "drafts/draft-agent-77") return jsonResponse({ draft: serverDraft });
      return jsonResponse({ error: "not found" }, 404);
    }),
  );

  await page.viewport(1440, 960);
  await using _screen = await render(
    <XtworkFeedbackBoard initialIntent={{ draftId: "draft-agent-77" }} />,
    { router: "/settings/feedback" },
  );

  await expect.element(page.getByTestId("feedback-draft-banner")).toBeVisible();
  await expect
    .element(page.getByTestId("feedback-content-input"))
    .toHaveValue("支持看板一键导出 Markdown 周报\n\n希望按周期导出已解决的意见清单。");
  await expect.element(page.getByTestId("feedback-compose-category-feature")).toHaveAttribute(
    "aria-checked",
    "true",
  );

  await page.getByTestId("feedback-github-fallback-btn").click();
  expect(openSpy).toHaveBeenCalledTimes(1);
  const openedUrl = String(openSpy.mock.calls[0]?.[0] ?? "");
  expect(openedUrl).toContain("https://github.com/oulkurt/Xtwork-v2-feedback/issues/new");
  expect(openedUrl).toContain("kind%3Afeature");
  expect(openedUrl).not.toContain("thread-normal-202");
});

it("renders offline fallback banner gracefully when source is local-fallback and updates nickname inline", async () => {
  let identity: FeedbackIdentityState = {
    installId: BASE_IDENTITY.installId,
    endpointUrl: BASE_IDENTITY.endpointUrl,
    repository: BASE_IDENTITY.repository,
    nickname: "匿名同学",
    effectiveName: "匿名同学",
  };
  const offlineBoard = makeBoard({
    source: "local-fallback",
    warning: "无法连接到意见箱服务，当前展示本地缓存数据。",
  });
  let boardRefreshCalls = 0;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = parseFeedbackPath(input);
      if (pathname === "bootstrap") {
        return jsonResponse(makeBootstrap({ identity, board: offlineBoard }));
      }
      if (pathname === "board") {
        boardRefreshCalls += 1;
        return jsonResponse(makeBoard({ source: "remote" }));
      }
      if (pathname === "profile" && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        const nextNickname = String(body.nickname ?? "");
        identity = {
          ...identity,
          nickname: nextNickname,
          effectiveName: nextNickname,
        };
        return jsonResponse({ identity });
      }
      return jsonResponse({ error: "not found" }, 404);
    }),
  );

  await page.viewport(1440, 960);
  await using _screen = await render(<XtworkFeedbackBoard />, {
    router: "/settings/feedback",
  });

  await expect.element(page.getByTestId("feedback-connection-pill")).toHaveTextContent("离线模式");
  await expect.element(page.getByTestId("feedback-offline-banner")).toBeVisible();
  await expect.element(page.getByText("无法连接到意见箱服务，当前展示本地缓存数据。")).toBeVisible();

  await page.getByTestId("feedback-nickname-chip").click();
  await page.getByLabelText("修改昵称").fill("小瞳体验官");
  await page.getByLabelText("保存昵称").click();
  await expect
    .element(page.getByTestId("feedback-nickname-chip").getByText("小瞳体验官"))
    .toBeVisible();

  await page.getByRole("button", { name: "重试同步" }).click();
  await vi.waitFor(() => {
    expect(boardRefreshCalls).toBe(1);
  });
  await expect.element(page.getByTestId("feedback-connection-pill")).toHaveTextContent("已同步");
  await expect.element(page.getByTestId("feedback-offline-banner")).not.toBeInTheDocument();
});

it("opens screenshot lightbox directly from card thumbnail and resets empty search filters cleanly", async () => {
  const sampleImage =
    "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='40' height='40'><rect width='40' height='40' fill='%2310b981'/></svg>";
  const itemWithImage: FeedbackItem = {
    ...SAMPLE_ITEMS[0]!,
    images: [sampleImage],
  };
  const bootstrap = makeBootstrap({
    board: makeBoard({ items: [itemWithImage, ...SAMPLE_ITEMS.slice(1)] }),
  });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const { pathname } = parseFeedbackPath(input);
      if (pathname === "bootstrap") return jsonResponse(bootstrap);
      return jsonResponse({ error: "not found" }, 404);
    }),
  );

  await page.viewport(1440, 960);
  await using _screen = await render(<XtworkFeedbackBoard />, {
    router: "/settings/feedback",
  });

  const thumbnail = page.getByLabelText("查看截图 1");
  await thumbnail.click();
  const lightbox = page.getByTestId("feedback-image-lightbox");
  await expect.element(lightbox).toBeVisible();
  await expect.element(lightbox).toHaveAttribute("role", "dialog");
  await expect.element(lightbox).toHaveAttribute("aria-modal", "true");
  await expect.element(lightbox).toHaveAttribute("aria-label", "截图预览");
  await expect.element(page.getByTestId("feedback-detail-dialog")).not.toBeInTheDocument();

  const closeBtn = page.getByRole("button", { name: "Close" });
  await vi.waitFor(() => {
    expect(document.activeElement).toBe(closeBtn.element());
  });
  await userEvent.keyboard("{Escape}");
  await expect.element(lightbox).not.toBeInTheDocument();
  await vi.waitFor(() => {
    expect(document.activeElement).toBe(thumbnail.element());
  });

  await page.getByTestId("feedback-search-input").fill("不存在的关键词_xyz");
  await expect.element(page.getByTestId("feedback-empty-filter")).toBeVisible();
  await page.getByTestId("feedback-reset-filters-btn").click();
  await expect.element(page.getByTestId("feedback-card-512")).toBeVisible();
});

it("keeps board scrollable on compact 768x500 viewport and supports keyboard Enter on list view rows", async () => {
  const offlineBoard = makeBoard({
    source: "local-fallback",
    warning: "当前无法连接反馈中转服务，已切换至本机离线视图。",
  });
  const bootstrap = makeBootstrap({ board: offlineBoard });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const { pathname } = parseFeedbackPath(input);
      if (pathname === "bootstrap") return jsonResponse(bootstrap);
      if (pathname === "items/481") {
        const target = SAMPLE_ITEMS.find((entry) => entry.number === 481)!;
        return jsonResponse({ item: { ...target, replies: [] } });
      }
      return jsonResponse({ error: "not found" }, 404);
    }),
  );

  await page.viewport(768, 500);
  await using _screen = await render(
    <div style={{ height: "500px", display: "flex", flexDirection: "column", overflow: "hidden" }}>
      <XtworkFeedbackBoard />
    </div>,
    { router: "/settings/feedback" },
  );

  const root = page.getByTestId("xtwork-feedback-board");
  await expect.element(root).toBeVisible();
  await expect.element(page.getByTestId("feedback-offline-banner")).toBeVisible();

  const rootEl = root.element();
  expect(getComputedStyle(rootEl).overflowY).toBe("auto");
  expect(rootEl.scrollHeight).toBeGreaterThan(rootEl.clientHeight);

  const cardEl = page.getByTestId("feedback-card-512").element();
  expect(cardEl.getBoundingClientRect().height).toBeGreaterThan(50);

  await page.getByTestId("feedback-view-list").click();
  await expect.element(page.getByTestId("feedback-list-view")).toBeVisible();

  const listTitleButton = page.getByTestId("feedback-list-title-481").element() as HTMLButtonElement;
  expect(listTitleButton.tagName).toBe("BUTTON");
  listTitleButton.focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByTestId("feedback-detail-dialog")).toBeVisible();
});

it("formats internal provider IDs in the recent-thread selector without leaking xtworkPi", async () => {
  const bootstrap = makeBootstrap({
    recentThreads: [
      {
        threadId: "thread-pi",
        title: "默认对话排查",
        provider: "xtworkPi",
        updatedAt: "2026-12-02T09:40:00.000Z",
        hasError: true,
      },
      {
        threadId: "thread-claude",
        title: "Claude 调试",
        provider: "claudeAgent",
        updatedAt: "2026-12-02T09:30:00.000Z",
        hasError: false,
      },
      {
        threadId: "thread-codex",
        title: "Codex 重构",
        provider: "codex",
        updatedAt: "2026-12-02T09:20:00.000Z",
        hasError: false,
      },
      {
        threadId: "thread-kimi",
        title: "Kimi 任务",
        provider: "xtworkKimiCode",
        updatedAt: "2026-12-02T09:10:00.000Z",
        hasError: false,
      },
      {
        threadId: "thread-qoder",
        title: "Qoder 任务",
        provider: "xtworkQoder",
        updatedAt: "2026-12-02T09:05:00.000Z",
        hasError: false,
      },
      {
        threadId: "thread-codebuddy",
        title: "Codebuddy 任务",
        provider: "xtworkCodebuddyCode",
        updatedAt: "2026-12-02T09:02:00.000Z",
        hasError: false,
      },
      {
        threadId: "thread-deepseek",
        title: "DeepSeek 任务",
        provider: "xtworkDeepseekHarness",
        updatedAt: "2026-12-02T09:01:00.000Z",
        hasError: false,
      },
      {
        threadId: "thread-custom",
        title: "自定义引擎",
        provider: "customEngine",
        updatedAt: "2026-12-02T09:00:00.000Z",
        hasError: false,
      },
    ],
  });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const { pathname } = parseFeedbackPath(input);
      if (pathname === "bootstrap") return jsonResponse(bootstrap);
      return jsonResponse({ error: "not found" }, 404);
    }),
  );

  await page.viewport(1440, 960);
  await using _screen = await render(<XtworkFeedbackBoard />, {
    router: "/settings/feedback",
  });

  await page.getByTestId("feedback-compose-btn").click();
  await expect.element(page.getByTestId("feedback-composer-dialog")).toBeVisible();
  await page.getByTestId("feedback-attach-session-switch").click();

  const selectEl = page.getByTestId("feedback-thread-select").element() as HTMLSelectElement;
  const optionTexts = Array.from(selectEl.options).map((option) => option.textContent ?? "");
  expect(optionTexts[0]).toContain("小瞳");
  expect(optionTexts[0]).not.toContain("xtworkPi");
  expect(optionTexts[1]).toContain("Claude Code");
  expect(optionTexts[2]).toContain("Codex");
  expect(optionTexts[3]).toContain("Kimi Code");
  expect(optionTexts[4]).toContain("Qoder");
  expect(optionTexts[5]).toContain("Codebuddy Code");
  expect(optionTexts[6]).toContain("DeepSeek Harness");
  expect(optionTexts[7]).toContain("customEngine");
});

it("splits single-input composer content cleanly into title and body across single-line and multi-line cases", () => {
  expect(splitFeedbackContent("   ")).toEqual({ title: "", body: "" });
  expect(splitFeedbackContent("侧边栏字号偏小")).toEqual({
    title: "侧边栏字号偏小",
    body: "侧边栏字号偏小",
  });
  expect(splitFeedbackContent("第一行作为标题\n\n第二行是详细复现步骤\n第三行补充")).toEqual({
    title: "第一行作为标题",
    body: "第二行是详细复现步骤\n第三行补充",
  });

  const longSentence =
    "在设置页切到暗色主题后回到意见箱看板，卡片底部签收按钮的边框在高分屏下出现轻微发虚。希望能提高暗色边框对比度并检查不同缩放比例下的渲染效果。";
  const splitLong = splitFeedbackContent(longSentence);
  expect(splitLong.title).toBe(
    "在设置页切到暗色主题后回到意见箱看板，卡片底部签收按钮的边框在高分屏下出现轻微发虚。",
  );
  expect(splitLong.body).toBe(
    "希望能提高暗色边框对比度并检查不同缩放比例下的渲染效果。",
  );

  const veryLongFirstLine = `${"测试内容".repeat(45)}\n后续说明`;
  const splitOversized = splitFeedbackContent(veryLongFirstLine);
  expect(splitOversized.title.length).toBeLessThanOrEqual(57);
  expect(splitOversized.title.endsWith("…")).toBe(true);
  expect(splitOversized.body).toBe(veryLongFirstLine);
});

it("protects dirty composer drafts against accidental Escape dismissal", async () => {
  const bootstrap = makeBootstrap();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const { pathname } = parseFeedbackPath(input);
      if (pathname === "bootstrap") return jsonResponse(bootstrap);
      if (pathname === "board") return jsonResponse(bootstrap.board);
      return jsonResponse({ error: "not found" }, 404);
    }),
  );

  await page.viewport(1440, 960);
  await using _screen = await render(<XtworkFeedbackBoard />, { router: "/settings/feedback" });

  await expect.element(page.getByTestId("feedback-compose-btn")).toBeVisible();
  await page.getByTestId("feedback-compose-btn").click();
  await expect.element(page.getByTestId("feedback-composer-dialog")).toBeVisible();

  await page.getByTestId("feedback-content-input").fill("尚未保存的意见草稿");
  await userEvent.keyboard("{Escape}");

  await expect.element(page.getByTestId("feedback-composer-discard-confirm")).toBeVisible();
  await expect.element(page.getByTestId("feedback-composer-dialog")).toBeVisible();

  await page
    .getByTestId("feedback-composer-discard-confirm")
    .getByRole("button", { name: "继续编辑" })
    .click();
  await expect.element(page.getByTestId("feedback-composer-discard-confirm")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("feedback-content-input")).toHaveValue("尚未保存的意见草稿");

  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByTestId("feedback-composer-discard-confirm")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByTestId("feedback-composer-dialog")).not.toBeInTheDocument();
});

it("guards detail replies against IME composition, error-empty overlap, draft clobbering, and accidental Escape", async () => {
  const sampleItem = { ...SAMPLE_ITEMS[0]!, replyCount: 0 };
  const bootstrap = makeBootstrap({
    board: makeBoard({ items: [sampleItem, ...SAMPLE_ITEMS.slice(1)] }),
  });
  let detailCalls = 0;
  let replyRequests = 0;
  let resolveReply: ((value: Response) => void) | null = null;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const { pathname } = parseFeedbackPath(input);
      if (pathname === "bootstrap") {
        return jsonResponse(bootstrap);
      }
      if (pathname === `items/${sampleItem.number}`) {
        detailCalls += 1;
        if (detailCalls === 1) {
          return jsonResponse({ error: "HTTP 502 Bad Gateway" }, 502);
        }
        return jsonResponse({ item: { ...sampleItem, replyCount: 0, replies: [] } });
      }
      if (method === "POST" && pathname === "reply") {
        replyRequests += 1;
        return await new Promise<Response>((resolve) => {
          resolveReply = resolve;
        });
      }
      return jsonResponse({ error: `Unexpected request: ${method} ${pathname}` }, 404);
    }),
  );

  await page.viewport(1440, 960);
  await using _screen = await render(<XtworkFeedbackBoard />, { router: "/settings/feedback" });
  await expect.element(page.getByTestId(`feedback-card-${sampleItem.number}`)).toBeVisible();
  await page.getByTestId(`feedback-card-${sampleItem.number}`).click();

  await expect.element(page.getByTestId("feedback-detail-dialog")).toBeVisible();
  await expect.element(page.getByTestId("feedback-detail-dialog").getByRole("alert")).toBeVisible();
  await expect
    .element(page.getByText("还没有回复，欢迎补充更多复现细节或使用体验。"))
    .not.toBeInTheDocument();

  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByTestId("feedback-detail-dialog")).not.toBeInTheDocument();

  await page.getByTestId(`feedback-card-${sampleItem.number}`).click();
  await expect.element(page.getByTestId("feedback-detail-dialog")).toBeVisible();
  await expect.element(page.getByText("还没有回复，欢迎补充更多复现细节或使用体验。")).toBeVisible();

  const replyBox = page.getByLabelText("回复内容");
  await replyBox.fill("第一段回复");
  const textareaEl = replyBox.element() as HTMLTextAreaElement;
  textareaEl.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Enter",
      metaKey: true,
      isComposing: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  expect(replyRequests).toBe(0);

  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByTestId("feedback-reply-discard-confirm")).toBeVisible();
  await page
    .getByTestId("feedback-reply-discard-confirm")
    .getByRole("button", { name: "继续编辑" })
    .click();
  await expect.element(page.getByTestId("feedback-reply-discard-confirm")).not.toBeInTheDocument();

  await page.getByTestId("feedback-reply-submit").click();
  await expect.poll(() => replyRequests).toBe(1);
  await replyBox.fill("第一段回复（继续补充中）");

  const nextReply: FeedbackReply = {
    id: "rep-5001",
    body: "第一段回复",
    createdAt: "2026-12-02T10:15:00.000Z",
    isMaintainer: false,
    authorName: "Richard Lin",
  };
  const updatedItem = { ...sampleItem, replyCount: 1, replies: [nextReply] };
  (resolveReply as ((value: Response) => void) | null)?.(jsonResponse({ item: updatedItem, reply: nextReply }));

  await expect.element(page.getByText("回复（1）")).toBeVisible();
  await expect.element(replyBox).toHaveValue("第一段回复（继续补充中）");
});

it("supports roving tabindex across tabs and arrow navigation inside the screenshot lightbox", async () => {
  const imageOne =
    "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='40' height='40'><rect width='40' height='40' fill='%2310b981'/></svg>";
  const imageTwo =
    "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='40' height='40'><rect width='40' height='40' fill='%233b82f6'/></svg>";
  const multiImageItem: FeedbackItem = {
    ...SAMPLE_ITEMS[0]!,
    images: [imageOne, imageTwo],
  };
  const bootstrap = makeBootstrap({
    board: makeBoard({ items: [multiImageItem, ...SAMPLE_ITEMS.slice(1)] }),
  });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const { pathname } = parseFeedbackPath(input);
      if (pathname === "bootstrap") return jsonResponse(bootstrap);
      if (pathname === `items/${multiImageItem.number}`) {
        return jsonResponse({ item: { ...multiImageItem, replies: [] } });
      }
      return jsonResponse({ error: "not found" }, 404);
    }),
  );

  await page.viewport(1440, 960);
  await using _screen = await render(<XtworkFeedbackBoard />, { router: "/settings/feedback" });

  const allTab = page.getByTestId("feedback-filter-all");
  await expect.element(allTab).toBeVisible();
  (allTab.element() as HTMLElement).focus();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(page.getByTestId("feedback-filter-bug")).toHaveAttribute("aria-selected", "true");
  await expect.element(page.getByTestId("feedback-filter-bug")).toHaveFocus();

  await page.getByTestId("feedback-filter-all").click();
  const rangeAll = page.getByTestId("feedback-range-all");
  (rangeAll.element() as HTMLElement).focus();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(page.getByTestId("feedback-range-week")).toHaveAttribute("aria-selected", "true");
  await expect.element(page.getByTestId("feedback-range-week")).toHaveFocus();

  await page.getByLabelText("查看截图 1").click();
  const lightbox = page.getByTestId("feedback-image-lightbox");
  await expect.element(lightbox).toBeVisible();
  await expect.element(lightbox.getByAltText("反馈截图 1")).toBeVisible();

  await userEvent.keyboard("{ArrowRight}");
  await expect.element(lightbox.getByAltText("反馈截图 2")).toBeVisible();

  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(lightbox.getByAltText("反馈截图 1")).toBeVisible();
});

it("tracks concurrent card signoffs independently, sorts items, and translates HTTP 500 board errors", async () => {
  const itemA: FeedbackItem = {
    ...SAMPLE_ITEMS[0]!,
    number: 201,
    title: "已完成待签收意见 A",
    status: "resolved",
    resolvedVersion: "v1.0.21",
    resolvedAt: "2026-12-01T08:00:00.000Z",
    isMine: true,
    replyCount: 3,
    createdAt: "2026-11-28T08:00:00.000Z",
    updatedAt: "2026-12-01T08:00:00.000Z",
  };
  const itemB: FeedbackItem = {
    ...SAMPLE_ITEMS[0]!,
    number: 202,
    title: "已完成待签收意见 B",
    status: "resolved",
    resolvedVersion: "v1.0.21",
    resolvedAt: "2026-12-02T09:00:00.000Z",
    isMine: true,
    replyCount: 15,
    createdAt: "2026-12-02T09:00:00.000Z",
    updatedAt: "2026-12-02T09:00:00.000Z",
  };
  const resolvers = new Map<number, (res: Response) => void>();
  let failBootstrapOnce = false;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const { pathname } = parseFeedbackPath(input);
      if (method === "GET" && pathname === "bootstrap") {
        if (failBootstrapOnce) {
          return jsonResponse({}, 500);
        }
        return jsonResponse(makeBootstrap({ board: makeBoard({ items: [itemA, itemB] }) }));
      }
      if (method === "POST" && pathname === "signoff") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { number?: number };
        const num = Number(body.number);
        return await new Promise<Response>((resolve) => {
          resolvers.set(num, resolve);
        });
      }
      return jsonResponse({ error: `Unexpected request: ${method} ${pathname}` }, 404);
    }),
  );

  await page.viewport(1440, 960);
  {
    await using _screen = await render(<XtworkFeedbackBoard />, { router: "/settings/feedback" });

    await expect.element(page.getByTestId("feedback-signoff-btn-201")).toBeVisible();
    await expect.element(page.getByTestId("feedback-signoff-btn-202")).toBeVisible();

    await page.getByTestId("feedback-signoff-btn-201").click();
    await page.getByTestId("feedback-signoff-btn-202").click();

    await expect.element(page.getByTestId("feedback-signoff-btn-201")).toBeDisabled();
    await expect.element(page.getByTestId("feedback-signoff-btn-202")).toBeDisabled();

    const signoffB = {
      signedBy: "Richard Lin",
      signedAt: "2026-12-02T10:30:00.000Z",
      version: "v1.0.21",
      ticketNumber: 202,
    };
    resolvers.get(202)?.(
      jsonResponse({
        signoff: signoffB,
        item: { ...itemB, signoff: signoffB },
      }),
    );

    await expect.element(page.getByTestId("feedback-signoff-stamp-202")).toBeVisible();
    await expect.element(page.getByTestId("feedback-signoff-btn-201")).toBeDisabled();

    const signoffA = {
      signedBy: "Richard Lin",
      signedAt: "2026-12-02T10:31:00.000Z",
      version: "v1.0.21",
      ticketNumber: 201,
    };
    resolvers.get(201)?.(
      jsonResponse({
        signoff: signoffA,
        item: { ...itemA, signoff: signoffA },
      }),
    );

    await expect.element(page.getByTestId("feedback-signoff-stamp-201")).toBeVisible();

    await page.getByTestId("feedback-sort-select").click();
    await page.getByRole("option", { name: "回复最多" }).click();
    await expect.element(page.getByTestId("feedback-sort-select")).toHaveTextContent("回复最多");
  }

  failBootstrapOnce = true;
  await using _errorScreen = await render(<XtworkFeedbackBoard />, { router: "/settings/feedback" });
  await expect.element(page.getByTestId("feedback-board-error")).toBeVisible();
  await expect.element(page.getByText("服务暂时不可用，请稍后重试。")).toBeVisible();
});
