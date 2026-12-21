import "~/index.css";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { GlobalFeedbackComposerHost } from "../feedback/GlobalFeedbackComposerHost";
import { openPluginPanelEvent } from "./pluginClient";
import { PluginActionReceipt } from "./PluginActionReceipt";

vi.mock("../../environments/primary/desktopAuth", () => ({
  readDesktopPrimaryBearerToken: async () => "test-token",
}));

afterEach(() => {
  vi.restoreAllMocks();
});

it("renders calendar__create receipt with default 30m label, opens panel, and supports undo", async () => {
  const openEvents: string[] = [];
  const onOpen = (event: Event) => {
    const detail = (event as CustomEvent<{ pluginId?: string }>).detail;
    if (detail?.pluginId) openEvents.push(detail.pluginId);
  };
  window.addEventListener(openPluginPanelEvent, onOpen);

  const fetchMock = vi.spyOn(window, "fetch").mockResolvedValue(Response.json({ id: "evt-1", deleted: true }));

  try {
    await using screen = await render(
      <PluginActionReceipt
        item={{
          kind: "calendar__create",
          id: "evt-1",
          title: "周会同步",
          allDay: false,
          startDate: "2026-12-01",
          startAt: "2026-12-01T10:00:00+08:00",
          endAt: "2026-12-01T10:30:00+08:00",
          timeZone: "Asia/Shanghai",
          location: "A301",
          defaultDurationApplied: true,
          createdAt: "2026-11-30T09:00:00.000Z",
        }}
      />,
    );

    await expect.element(screen.getByText("已添加到日程：周会同步")).toBeVisible();
    await expect.element(screen.getByText("默认 30 分钟")).toBeVisible();
    await expect.element(screen.getByText("A301")).toBeVisible();

    await screen.getByRole("button", { name: "打开日程" }).click();
    expect(openEvents).toEqual(["calendar"]);

    await screen.getByRole("button", { name: "撤销" }).click();
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/xtwork/plugins/calendar/view-call",
        expect.objectContaining({ method: "POST" }),
      );
    });
    await expect.element(screen.getByText("已撤销日程：周会同步")).toBeVisible();
  } finally {
    window.removeEventListener(openPluginPanelEvent, onOpen);
  }
});

it("renders obsidian__write conflict notice and opens obsidian panel", async () => {
  const openEvents: string[] = [];
  const onOpen = (event: Event) => {
    const detail = (event as CustomEvent<{ pluginId?: string }>).detail;
    if (detail?.pluginId) openEvents.push(detail.pluginId);
  };
  window.addEventListener(openPluginPanelEvent, onOpen);

  try {
    await using screen = await render(
      <PluginActionReceipt
        item={{
          kind: "obsidian__write",
          written: false,
          conflict: true,
          path: "daily/today.md",
          currentSha256: "deadbeef",
        }}
      />,
    );

    await expect
      .element(screen.getByText("笔记写入冲突（文件已变更，未覆盖）：daily/today.md"))
      .toBeVisible();
    await screen.getByRole("button", { name: "打开笔记库" }).click();
    expect(openEvents).toEqual(["obsidian"]);
  } finally {
    window.removeEventListener(openPluginPanelEvent, onOpen);
  }
});

it("renders app__prepare_feedback draft receipt with shield notice and navigates to /settings/feedback", async () => {
  await using screen = await render(
    <PluginActionReceipt
      item={{
        kind: "app__prepare_feedback",
        draftId: "draft_9f8e7d6c",
        category: "bug",
        title: "切换模型渠道后列表未刷新",
        bodyPreview: "在模型渠道页保存后返回对话页，下拉列表仍显示旧模型。",
        threadId: "thread-err-101",
        attachSession: true,
        createdAt: "2026-12-02T09:30:00.000Z",
      }}
    />,
    { router: "/" },
  );

  await expect.element(screen.getByTestId("feedback-draft-receipt")).toBeVisible();
  await expect.element(screen.getByText("Bug")).toBeVisible();
  await expect.element(screen.getByText("已整理反馈草稿：切换模型渠道后列表未刷新")).toBeVisible();
  await expect
    .element(screen.getByText("在模型渠道页保存后返回对话页，下拉列表仍显示旧模型。"))
    .toBeVisible();
  await expect
    .element(screen.getByText("已关联当前对话（提交时可手动勾选脱敏附带，仅开发者可见）"))
    .toBeVisible();

  await screen.getByRole("button", { name: "查看并提交反馈" }).click();
  await vi.waitFor(() => {
    expect(screen.router?.state.location.pathname).toBe("/settings/feedback");
    expect(screen.router?.state.location.search).toEqual({
      draftId: "draft_9f8e7d6c",
      compose: "1",
    });
  });
});

it("renders feature feedback draft receipt without session shield when attachSession is false", async () => {
  await using screen = await render(
    <PluginActionReceipt
      item={{
        kind: "app__prepare_feedback",
        draftId: "draft_feature01",
        category: "feature",
        title: "支持批量导出已解决反馈",
        bodyPreview: "",
        attachSession: false,
        createdAt: "2026-12-02T09:40:00.000Z",
      }}
    />,
    { router: "/" },
  );

  await expect.element(screen.getByText("新功能请求")).toBeVisible();
  await expect.element(screen.getByText("已整理反馈草稿：支持批量导出已解决反馈")).toBeVisible();
  await expect
    .element(screen.getByText("已关联当前对话（提交时可手动勾选脱敏附带，仅开发者可见）"))
    .not.toBeInTheDocument();
});

it("renders app__prepare_feedback safely without a RouterProvider and hides navigation button", async () => {
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  await using screen = await render(
    <PluginActionReceipt
      item={{
        kind: "app__prepare_feedback",
        draftId: "draft_no_router",
        category: "bug",
        title: "独立渲染测试",
        bodyPreview: "在没有路由上下文时不应告警",
        attachSession: false,
        createdAt: "2026-12-02T09:45:00.000Z",
      }}
    />,
    { router: false },
  );

  await expect.element(screen.getByTestId("feedback-draft-receipt")).toBeVisible();
  await expect.element(screen.getByText("已整理反馈草稿：独立渲染测试")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "查看并提交反馈" })).not.toBeInTheDocument();
  expect(warnSpy).not.toHaveBeenCalled();
});

it("opens GlobalFeedbackComposerHost in-place from app__prepare_feedback receipt and updates card after submit", async () => {
  let submittedPayload: Record<string, unknown> | null = null;
  vi.spyOn(window, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/api/xtwork/feedback/bootstrap")) {
      return Response.json({
        identity: {
          installId: "0123456789abcdef0123456789abcdef",
          nickname: "小瞳测试员",
          effectiveName: "小瞳测试员",
          endpointUrl: "https://feedback.skykale.cn",
          repository: "oulkurt/Xtwork-v2-feedback",
        },
        board: {
          source: "remote",
          endpointUrl: "https://feedback.skykale.cn",
          repository: "oulkurt/Xtwork-v2-feedback",
          items: [],
          counts: { proposed: 0, accepted: 0, resolved: 0, declined: 0 },
          contributors: {
            week: { resolvedTotal: 0, contributorTotal: 0, leaders: [] },
            month: { resolvedTotal: 0, contributorTotal: 0, leaders: [] },
            all: { resolvedTotal: 0, contributorTotal: 0, leaders: [] },
          },
          changelog: [],
          syncedAt: "2026-12-09T03:00:00.000Z",
        },
        recentThreads: [
          {
            threadId: "thread-err-202",
            title: "模型渠道异常会话",
            provider: "xtworkPi",
            updatedAt: "2026-12-09T03:00:00.000Z",
          },
        ],
        drafts: [],
      });
    }
    if (url.endsWith("/api/xtwork/feedback/drafts/draft_inline99")) {
      return Response.json({
        draft: {
          draftId: "draft_inline99",
          category: "bug",
          title: "切换模型后列表未刷新",
          body: "在模型渠道页保存后返回对话页，下拉列表仍显示旧模型。",
          threadId: "thread-err-202",
          attachSession: true,
          includeConversationText: false,
          createdAt: "2026-12-09T03:00:00.000Z",
          source: "agent",
        },
      });
    }
    if (url.endsWith("/api/xtwork/feedback/submit")) {
      submittedPayload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return Response.json({
        item: {
          number: 99,
          title: "切换模型后列表未刷新",
          body: "在模型渠道页保存后返回对话页，下拉列表仍显示旧模型。",
          category: "bug",
          status: "proposed",
          createdAt: "2026-12-09T03:01:00.000Z",
          updatedAt: "2026-12-09T03:01:00.000Z",
          author: {
            displayName: "小瞳测试员",
            avatarColor: "#1d4ed8",
            isCompanyMember: false,
            isCurrentUser: true,
          },
          images: [],
          replyCount: 0,
          isMine: true,
        },
      });
    }
    return new Response("not found", { status: 404 });
  });

  await using screen = await render(
    <>
      <PluginActionReceipt
        item={{
          kind: "app__prepare_feedback",
          draftId: "draft_inline99",
          category: "bug",
          title: "切换模型后列表未刷新",
          bodyPreview: "在模型渠道页保存后返回对话页，下拉列表仍显示旧模型。",
          threadId: "thread-err-202",
          attachSession: true,
          createdAt: "2026-12-09T03:00:00.000Z",
        }}
      />
      <GlobalFeedbackComposerHost />
    </>,
    { router: "/" },
  );

  await screen.getByRole("button", { name: "查看并提交反馈" }).click();
  await expect.element(screen.getByTestId("feedback-composer-dialog")).toBeVisible();
  expect(screen.router?.state.location.pathname).toBe("/");

  await vi.waitFor(() => {
    expect(
      (screen.getByTestId("feedback-content-input").element() as HTMLTextAreaElement).value,
    ).toContain("切换模型后列表未刷新");
  });

  await screen.getByTestId("feedback-compose-submit").click();
  await vi.waitFor(() => {
    expect(submittedPayload).not.toBeNull();
  });
  const feedbackPayload = submittedPayload as unknown as { readonly draftId?: string; readonly attachSession?: boolean };
  expect(feedbackPayload.draftId).toBe("draft_inline99");
  expect(feedbackPayload.attachSession).toBe(false);
  expect(screen.router?.state.location.pathname).toBe("/");

  await expect.element(screen.getByText("已提交至意见箱 #99：切换模型后列表未刷新")).toBeVisible();
  await screen.getByRole("button", { name: "查看 #99" }).click();
  await vi.waitFor(() => {
    expect(screen.router?.state.location.pathname).toBe("/settings/feedback");
    expect(screen.router?.state.location.search).toEqual({ item: "99" });
  });
});

it("retains fallback draft summary in GlobalFeedbackComposerHost when server draft expired", async () => {
  vi.spyOn(window, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/api/xtwork/feedback/bootstrap")) {
      return Response.json({
        identity: {
          installId: "0123456789abcdef0123456789abcdef",
          nickname: "小瞳用户",
          effectiveName: "小瞳用户",
          endpointUrl: "https://feedback.skykale.cn",
          repository: "oulkurt/Xtwork-v2-feedback",
        },
        board: {
          source: "remote",
          endpointUrl: "https://feedback.skykale.cn",
          repository: "oulkurt/Xtwork-v2-feedback",
          items: [],
          counts: { proposed: 0, accepted: 0, resolved: 0, declined: 0 },
          contributors: {
            week: { resolvedTotal: 0, contributorTotal: 0, leaders: [] },
            month: { resolvedTotal: 0, contributorTotal: 0, leaders: [] },
            all: { resolvedTotal: 0, contributorTotal: 0, leaders: [] },
          },
          changelog: [],
          syncedAt: "2026-12-09T03:00:00.000Z",
        },
        recentThreads: [],
        drafts: [],
      });
    }
    return Response.json({ error: "找不到指定的反馈草稿。" }, { status: 404 });
  });

  await using screen = await render(
    <>
      <PluginActionReceipt
        item={{
          kind: "app__prepare_feedback",
          draftId: "draft_expired1",
          category: "feature",
          title: "支持快捷键切换主题",
          bodyPreview: "希望在任意页面都能通过快捷键切换亮暗主题。",
          attachSession: false,
          createdAt: "2026-12-09T03:00:00.000Z",
        }}
      />
      <GlobalFeedbackComposerHost />
    </>,
    { router: "/" },
  );

  await screen.getByRole("button", { name: "查看并提交反馈" }).click();
  await expect.element(screen.getByTestId("feedback-composer-dialog")).toBeVisible();
  await expect
    .element(screen.getByText("草稿缓存已过期，已保留对话中的反馈摘要，可直接修改后提交。"))
    .toBeVisible();
  expect(
    (screen.getByTestId("feedback-content-input").element() as HTMLTextAreaElement).value,
  ).toBe("支持快捷键切换主题\n\n希望在任意页面都能通过快捷键切换亮暗主题。");
});
