import "~/index.css";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { dispatchPluginViewsNotify } from "../plugins/pluginClient";
import { usePluginDockStore } from "../plugins/pluginDockStore";
import { ToastProvider } from "../ui/toast";
import { CalendarWorkspace } from "./CalendarWorkspace";
import { PlanningReminderRail } from "./PlanningReminderRail";

vi.mock("../../environments/primary/desktopAuth", () => ({
  readDesktopPrimaryBearerToken: async () => "test-token",
}));

describe("CalendarWorkspace & PlanningReminderRail", () => {
  beforeEach(() => {
    vi.stubGlobal("desktopBridge", {
      platform: "darwin",
      getPrimaryEnvironmentBearerToken: async () => "test-token",
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders week/month views, creates an event, edits with conflict alert, and handles reminders", async () => {
    const now = Date.now();
    const events: Array<Record<string, unknown>> = [
      {
        id: "ev-1",
        title: "现有产品周会",
        notes: "同步进度",
        startAt: now,
        endAt: now + 3_600_000,
        allDay: false,
        tags: [],
        reminders: [],
        createdAt: now,
        updatedAt: now,
      },
    ];
    const groups: Array<Record<string, unknown>> = [];
    const tags: Array<Record<string, unknown>> = [];
    let simulateConflict = false;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        const jsonResp = (data: unknown, status = 200) =>
          new Response(JSON.stringify(data), {
            status,
            headers: { "content-type": "application/json" },
          });

        if (url.startsWith("/api/xtwork/calendar/events") && method === "GET") {
          return jsonResp({ events });
        }
        if (url.startsWith("/api/xtwork/calendar/events") && method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          const created = {
            id: `ev-${events.length + 1}`,
            title: body.title,
            notes: body.notes,
            startAt: body.startAt,
            endAt: body.endAt,
            allDay: Boolean(body.allDay),
            tags: [],
            reminders: [],
            createdAt: now + 100,
            updatedAt: now + 100,
          };
          events.push(created);
          return jsonResp({ event: created }, 201);
        }
        if (url.includes("/api/xtwork/calendar/events/") && method === "PATCH") {
          if (simulateConflict) {
            return jsonResp(
              { error: "日程已被其他窗口修改，请重新加载后再试", code: "conflict" },
              409,
            );
          }
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          const target = events[0]!;
          Object.assign(target, body, { updatedAt: Number(target.updatedAt) + 10 });
          return jsonResp({ event: target });
        }
        if (url.startsWith("/api/xtwork/calendar/groups") && method === "GET") {
          return jsonResp({ groups });
        }
        if (url.startsWith("/api/xtwork/calendar/tags") && method === "GET") {
          return jsonResp({ tags });
        }
        if (url.startsWith("/api/xtwork/calendar/native/status")) {
          return jsonResp({
            supported: true,
            calendar: { entity: "calendar", status: "not-determined" },
            reminder: { entity: "reminder", status: "not-determined" },
          });
        }
        if (url.startsWith("/api/xtwork/calendar/native/profiles")) {
          return jsonResp({ profiles: [] });
        }
        return jsonResp({});
      }),
    );

    await using screen = await render(
      <div style={{ height: "720px", width: "1100px" }}>
        <CalendarWorkspace />
      </div>,
    );
    await expect.element(screen.getByTestId("calendar-week-grid")).toBeVisible();
    await expect.element(screen.getByText("现有产品周会").first()).toBeVisible();

    await screen.getByRole("button", { name: "月", exact: true }).click();
    await expect.element(screen.getByTestId("calendar-month-grid")).toBeVisible();
    const firstMonthCell = document.querySelector(
      '[data-testid="calendar-month-grid"] [role="button"][tabindex="0"]',
    ) as HTMLElement | null;
    expect(firstMonthCell).not.toBeNull();
    firstMonthCell!.focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByTestId("calendar-create-dialog")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="calendar-create-dialog"]')).toBeNull();
    });
    await screen.getByRole("button", { name: "周", exact: true }).click();
    await expect.element(screen.getByTestId("calendar-week-grid")).toBeVisible();

    await screen.getByTestId("calendar-new-event-btn").click();
    await expect.element(page.getByTestId("calendar-create-dialog")).toBeVisible();
    await page.getByLabelText("日程标题").fill("新建测试日程");
    await page.getByRole("button", { name: "创建", exact: true }).click();
    await expect.element(screen.getByText("新建测试日程").first()).toBeVisible();

    simulateConflict = true;
    await screen.getByText("现有产品周会").first().click();
    await expect.element(screen.getByTestId("calendar-event-inspector")).toBeVisible();
    await expect.element(screen.getByText("已自动保存")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "已保存", exact: true })).toBeDisabled();
    await screen.getByLabelText("编辑日程标题").fill("冲突修改");
    await expect.element(screen.getByText("待自动保存…")).toBeVisible();
    await screen.getByRole("button", { name: "保存", exact: true }).click();
    await expect.element(screen.getByTestId("calendar-conflict-banner")).toBeVisible();
    await screen.getByRole("button", { name: "重新加载", exact: true }).click();
    await expect.element(screen.getByText("覆盖当前未保存修改？")).toBeVisible();
    await screen.getByRole("button", { name: "取消", exact: true }).click();
  });

  it("keeps todo completion separate from event editing, drag, deletion, and native sync", async ({ onTestFinished }) => {
    const { catalog } = usePluginDockStore.getState();
    onTestFinished(() => {
      usePluginDockStore.setState({ catalog });
    });
    usePluginDockStore.setState({
      catalog: [{
        pluginId: "todo",
        viewId: "todo",
        title: "待办",
        shortTitle: "待办",
        iconKey: "list-todo",
        defaultSurface: "right-panel",
      }],
    });
    const baseDay = new Date();
    baseDay.setHours(10, 0, 0, 0);
    const startAt = baseDay.getTime();
    const events: Array<Record<string, unknown>> = [
      {
        id: "ev-drag",
        title: "拖拽调试日程",
        notes: "",
        startAt,
        endAt: startAt + 3_600_000,
        allDay: false,
        groupId: "grp-1",
        group: { id: "grp-1", scope: "calendar", name: "工作", color: "#2563eb", sortOrder: 0, createdAt: 1, updatedAt: 1 },
        tags: [],
        reminders: [],
        createdAt: 1,
        updatedAt: 100,
      },
    ];
    const groups: Array<Record<string, unknown>> = [
      { id: "grp-1", scope: "calendar", name: "工作", color: "#2563eb", sortOrder: 0, createdAt: 1, updatedAt: 1 },
    ];
    const timestamp = baseDay.toISOString();
    const task = { id: "task-1", title: "提交周报", archived: false, createdAt: timestamp };
    const dueEntry = {
      id: "due:task-1",
      taskId: task.id,
      date: baseDay.toLocaleDateString("sv-SE"),
      startTime: "",
      duration: 30,
      derived: true,
      status: "open",
      updatedAt: timestamp,
    };
    const completions: unknown[] = [];
    let patchCount = 0;
    let releasePatch!: () => void;
    const patchGate = new Promise<void>((resolve) => {
      releasePatch = resolve;
    });
    let recreateCalls = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        const jsonResp = (data: unknown, status = 200) =>
          new Response(JSON.stringify(data), {
            status,
            headers: { "content-type": "application/json" },
          });

        if (url === "/api/xtwork/plugins/todo/view-call" && method === "POST") {
          const body = JSON.parse(String(init?.body));
          if (body.method === "plannerSnapshot") {
            return jsonResp({ items: [task], entries: [], dueEntries: [dueEntry] });
          }
          if (body.method === "complete") {
            completions.push(body.input);
            dueEntry.status = "done";
            dispatchPluginViewsNotify("todo");
            return jsonResp({});
          }
        }
        if (url.startsWith("/api/xtwork/calendar/events") && method === "GET") {
          return jsonResp({ events });
        }
        if (url.startsWith("/api/xtwork/calendar/events") && method === "POST") {
          recreateCalls += 1;
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          const created = {
            id: `ev-restored-${recreateCalls}`,
            title: body.title,
            notes: body.notes,
            startAt: body.startAt,
            endAt: body.endAt,
            allDay: Boolean(body.allDay),
            tags: [],
            reminders: [],
            createdAt: 200,
            updatedAt: 200,
          };
          events.push(created);
          return jsonResp({ event: created }, 201);
        }
        if (url.includes("/api/xtwork/calendar/events/") && method === "PATCH") {
          patchCount += 1;
          await patchGate;
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          const target = events[0]!;
          Object.assign(target, body, { updatedAt: Number(target.updatedAt) + 10 });
          return jsonResp({ event: target });
        }
        if (url.includes("/api/xtwork/calendar/events/") && method === "DELETE") {
          const id = url.split("/").pop() ?? "";
          const idx = events.findIndex((item) => item.id === id);
          if (idx >= 0) events.splice(idx, 1);
          return jsonResp({ deleted: true });
        }
        if (url.startsWith("/api/xtwork/calendar/groups") && method === "GET") {
          return jsonResp({ groups });
        }
        if (url.startsWith("/api/xtwork/calendar/groups/") && method === "DELETE") {
          groups.length = 0;
          return jsonResp({ deleted: true });
        }
        if (url.startsWith("/api/xtwork/calendar/tags")) {
          return jsonResp({ tags: [] });
        }
        if (url.startsWith("/api/xtwork/calendar/native/status")) {
          return jsonResp({
            supported: true,
            calendar: { entity: "calendar", status: "not-determined" },
            reminder: { entity: "reminder", status: "not-determined" },
          });
        }
        if (url.startsWith("/api/xtwork/calendar/native/profiles")) {
          return jsonResp({ profiles: [] });
        }
        if (url.startsWith("/api/xtwork/calendar/native/request-access")) {
          return jsonResp({}, 500);
        }
        return jsonResp({});
      }),
    );

    await using screen = await render(
      <ToastProvider>
        <div style={{ height: "720px", width: "1100px" }}>
          <CalendarWorkspace />
        </div>
      </ToastProvider>,
    );

    await expect.element(screen.getByTestId("calendar-week-grid")).toBeVisible();

    await expect.element(screen.getByText("拖拽调试日程").first()).toBeVisible();
    await screen.getByRole("button", { name: "截止 · 提交周报" }).click();
    await page.getByRole("button", { name: "标记完成" }).click();
    await expect.element(screen.getByRole("button", { name: "已完成 · 提交周报" })).toBeVisible();
    expect(completions).toEqual([{ id: task.id, done: true }]);
    expect(patchCount).toBe(0);

    await screen.getByTestId("calendar-group-tag-trigger").click();
    await expect.element(page.getByTestId("calendar-group-tag-popover")).toBeVisible();
    await page.getByRole("button", { name: "删除分组 工作", exact: true }).click();
    await expect.element(page.getByRole("button", { name: "确认删除分组 工作", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "确认删除分组 工作", exact: true }).click();
    await vi.waitFor(() => {
      expect(groups.length).toBe(0);
    });
    await userEvent.keyboard("{Escape}");

    await screen.getByTestId("calendar-native-sync-trigger").click();
    await expect.element(page.getByTestId("calendar-native-sync-popover")).toBeVisible();
    await page.getByRole("button", { name: "授权并选择目标", exact: true }).click();
    await expect.element(page.getByText(/服务暂时不可用/)).toBeVisible();
    await userEvent.keyboard("{Escape}");

    const eventEl = document.querySelector('[data-calendar-event="ev-drag"]') as HTMLElement;
    const rect = eventEl.getBoundingClientRect();
    eventEl.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        button: 0,
        pointerId: 1,
        clientX: rect.left + 12,
        clientY: rect.top + 12,
      }),
    );
    window.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        pointerId: 1,
        clientX: rect.left + 12,
        clientY: rect.top + 64,
      }),
    );
    await expect.element(screen.getByTestId("calendar-drag-ghost")).toBeVisible();
    await expect.element(screen.getByTestId("calendar-drag-time-badge")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="calendar-drag-ghost"]')).toBeNull();
    });
    expect(patchCount).toBe(0);

    eventEl.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        button: 0,
        pointerId: 2,
        clientX: rect.left + 12,
        clientY: rect.top + 12,
      }),
    );
    window.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        pointerId: 2,
        clientX: rect.left + 12,
        clientY: rect.top + 64,
      }),
    );
    window.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        pointerId: 2,
        clientX: rect.left + 12,
        clientY: rect.top + 64,
      }),
    );
    await vi.waitFor(() => {
      expect(patchCount).toBe(1);
    });
    const movedTop = Number.parseFloat(
      (document.querySelector('[data-calendar-event="ev-drag"]') as HTMLElement).style.top,
    );
    expect(movedTop).toBeGreaterThan((10 * 52));
    releasePatch();

    await screen.getByText("拖拽调试日程").first().click();
    await expect.element(screen.getByTestId("calendar-event-inspector")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="calendar-event-inspector"]')).toBeNull();
    });

    await screen.getByText("拖拽调试日程").first().click();
    await expect.element(screen.getByTestId("calendar-event-inspector")).toBeVisible();
    await screen.getByRole("button", { name: "删除", exact: true }).click();
    await vi.waitFor(() => {
      expect(document.querySelector('[data-calendar-event="ev-drag"]')).toBeNull();
    });
    const undoBtn = page.getByRole("button", { name: "撤销", exact: true });
    await expect.element(undoBtn).toBeVisible();
    await undoBtn.click();
    await vi.waitFor(() => {
      expect(recreateCalls).toBe(1);
      expect(document.querySelector('[data-calendar-event="ev-restored-1"]')).not.toBeNull();
    });
  });

  it("renders inspector as an overlay drawer in narrow 480px Dock containers", async () => {
    const now = Date.now();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.startsWith("/api/xtwork/calendar/events")) {
          return new Response(
            JSON.stringify({
              events: [
                {
                  id: "ev-narrow",
                  title: "窄屏日程",
                  startAt: now,
                  endAt: now + 3_600_000,
                  allDay: false,
                  tags: [],
                  reminders: [],
                  createdAt: now,
                  updatedAt: now,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ groups: [], tags: [], profiles: [], supported: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    await using screen = await render(
      <div style={{ height: "640px", width: "480px" }}>
        <CalendarWorkspace />
      </div>,
    );
    await expect.element(screen.getByTestId("calendar-week-grid")).toBeVisible();
    await screen.getByText("窄屏日程").first().click();
    const inspector = screen.getByTestId("calendar-event-inspector");
    await expect.element(inspector).toBeVisible();
    expect(getComputedStyle(inspector.element()).position).toBe("absolute");
  });

  it("displays active due reminders and handles snooze with per-item lock", async () => {
    const now = Date.now();
    const activeReminders = [
      {
        id: "rem-1",
        targetType: "calendar_event",
        targetId: "ev-1",
        targetTitle: "上线前检查",
        triggerAt: now - 30_000,
        status: "pending",
        origin: "manual",
        tags: [],
        createdAt: now - 60_000,
        updatedAt: now - 60_000,
      },
    ];
    let snoozedMinutes = 0;
    let snoozeCalls = 0;
    let releaseSnooze!: () => void;
    const snoozeGate = new Promise<void>((resolve) => {
      releaseSnooze = resolve;
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/api/xtwork/calendar/reminders/active")) {
          return new Response(JSON.stringify({ reminders: activeReminders }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/snooze")) {
          snoozeCalls += 1;
          await snoozeGate;
          const body = JSON.parse(String(init?.body ?? "{}")) as { minutes: number };
          snoozedMinutes = body.minutes;
          activeReminders.length = 0;
          return new Response(JSON.stringify({ reminder: { id: "rem-1" } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }),
    );

    await using screen = await render(<PlanningReminderRail enabled />);
    const rail = screen.getByTestId("planning-reminder-rail");
    await expect.element(rail).toBeVisible();
    expect(rail.element().className).toContain("bottom-16");
    await expect.element(screen.getByText("上线前检查")).toBeVisible();
    const snoozeBtn = screen.getByRole("button", { name: "10 分钟", exact: true }).element() as HTMLButtonElement;
    snoozeBtn.click();
    snoozeBtn.click();
    releaseSnooze();
    await vi.waitFor(() => {
      expect(snoozedMinutes).toBe(10);
      expect(snoozeCalls).toBe(1);
    });
  });
});
