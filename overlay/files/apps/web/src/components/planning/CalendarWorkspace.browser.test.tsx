import "~/index.css";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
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
    await screen.getByRole("button", { name: "周", exact: true }).click();
    await expect.element(screen.getByTestId("calendar-week-grid")).toBeVisible();

    await screen.getByTestId("calendar-new-event-btn").click();
    await expect.element(screen.getByTestId("calendar-create-dialog")).toBeVisible();
    await screen.getByLabelText("日程标题").fill("新建测试日程");
    await screen.getByRole("button", { name: "创建", exact: true }).click();
    await expect.element(screen.getByText("新建测试日程").first()).toBeVisible();

    simulateConflict = true;
    await screen.getByText("现有产品周会").first().click();
    await expect.element(screen.getByTestId("calendar-event-inspector")).toBeVisible();
    await screen.getByLabelText("编辑日程标题").fill("冲突修改");
    await screen.getByRole("button", { name: "保存", exact: true }).click();
    await expect.element(screen.getByTestId("calendar-conflict-banner")).toBeVisible();
  });

  it("displays active due reminders and handles snooze", async () => {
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
    await expect.element(screen.getByTestId("planning-reminder-rail")).toBeVisible();
    await expect.element(screen.getByText("上线前检查")).toBeVisible();
    await screen.getByRole("button", { name: "10 分钟", exact: true }).click();
    await vi.waitFor(() => {
      expect(snoozedMinutes).toBe(10);
    });
  });
});
