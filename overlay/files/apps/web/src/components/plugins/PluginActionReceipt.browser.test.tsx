import "~/index.css";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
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
