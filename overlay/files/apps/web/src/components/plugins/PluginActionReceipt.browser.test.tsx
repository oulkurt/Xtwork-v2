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
