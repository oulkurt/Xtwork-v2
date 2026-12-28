import "~/index.css";
import {
  DEFAULT_TEAM_HOST_PORT,
  DEFAULT_TEAM_POLICY,
  DEFAULT_TEAM_RELAY_URL,
  type TeamChannel,
  type TeamInviteRecord,
  type TeamMembersView,
  type TeamMessage,
  type TeamPolicy,
  type TeamStatusResponse,
  type TeamWireEvent,
} from "@t3tools/shared/xtworkTeam";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { ToastProvider } from "../ui/toast";
import { TeamSidebarSlot } from "./TeamSidebarSlot";
import { XtworkTeamView } from "./XtworkTeamView";
import { dispatchTeamStatusChanged } from "./teamApiClient";

vi.mock("../../environments/primary/desktopAuth", () => ({
  readDesktopPrimaryBearerToken: async () => "test-team-bearer",
}));

const activeStreamControllers: Array<ReadableStreamDefaultController<Uint8Array>> = [];

afterEach(() => {
  for (const controller of activeStreamControllers.splice(0, activeStreamControllers.length)) {
    try {
      controller.close();
    } catch {
      undefined;
    }
  }
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith("xtwork:team:v1:")) localStorage.removeItem(key);
  }
  vi.restoreAllMocks();
});

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createOpenSseResponse(): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      activeStreamControllers.push(controller);
      controller.enqueue(new TextEncoder().encode(": connected\n\n"));
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function parseTeamApiPath(input: RequestInfo | URL): string {
  const raw =
    typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const url = new URL(raw, window.location.origin);
  return `${url.pathname}${url.search}`;
}

function makeHostStatus(overrides?: {
  readonly connectedMemberIds?: ReadonlyArray<string>;
  readonly relayEnabled?: boolean;
  readonly draft?: TeamStatusResponse["draft"];
}): TeamStatusResponse {
  return {
    protocolVersion: 1,
    mode: "host",
    host: {
      running: true,
      hostError: null,
      port: DEFAULT_TEAM_HOST_PORT,
      teamName: "核心研发群",
      hostName: "林小瞳",
      hostAvatar: null,
      lanUrls: [`http://192.168.1.20:${DEFAULT_TEAM_HOST_PORT}`],
      connectedMemberIds: overrides?.connectedMemberIds ?? ["m-1"],
      memberCount: 2,
      channelCount: 1,
      relay: {
        enabled: overrides?.relayEnabled ?? false,
        serverUrl: DEFAULT_TEAM_RELAY_URL,
        publicUrl: overrides?.relayEnabled ? "https://relay.example.test/team/abc" : null,
        state: overrides?.relayEnabled ? "connected" : "idle",
        lastError: null,
        connectedAt: null,
        hasToken: false,
      },
    },
    client: null,
    policy: DEFAULT_TEAM_POLICY,
    draft: overrides?.draft ?? null,
  };
}

const SAMPLE_CHANNELS: ReadonlyArray<TeamChannel> = [
  {
    id: "ch-general",
    name: "general",
    kind: "channel",
    linkedThreadId: null,
    messageCount: 1,
    lastMessageSeq: 1,
    lastMessageAt: "2026-04-12T09:00:00.000Z",
    generating: false,
    createdAt: "2026-04-12T08:00:00.000Z",
    archivedAt: null,
  },
];

const SAMPLE_MESSAGES: ReadonlyArray<TeamMessage> = [
  {
    seq: 1,
    id: "msg-1",
    channelId: "ch-general",
    role: "user",
    author: { memberId: "organizer", name: "林小瞳", avatar: null },
    text: "欢迎来到团队频道",
    attachments: [],
    replyToId: null,
    quote: null,
    sentAtTimeZone: null,
    createdAt: "2026-04-12T09:00:00.000Z",
  },
];

const SAMPLE_MEMBERS: TeamMembersView = {
  teamName: "核心研发群",
  organizer: { memberId: "organizer", name: "林小瞳", avatar: null },
  members: [
    {
      id: "m-1",
      name: "陈同学",
      avatar: null,
      role: "member",
      status: "active",
      online: true,
      invitedAt: "2026-04-11T08:00:00.000Z",
      joinedAt: "2026-04-11T09:00:00.000Z",
      revokedAt: null,
      lastSeenAt: "2026-04-12T09:30:00.000Z",
    },
  ],
};

const SAMPLE_INVITES: ReadonlyArray<TeamInviteRecord> = [
  {
    id: "inv-1",
    name: "张工程师",
    createdAt: "2026-04-12T07:00:00.000Z",
    expiresAt: "2026-04-19T07:00:00.000Z",
    usedBy: null,
    usedAt: null,
  },
];

it("updates TeamSidebarSlot live when team status change events fire", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const path = parseTeamApiPath(input);
    if (path.startsWith("/api/xtwork/team/status")) {
      return jsonResponse({
        protocolVersion: 1,
        mode: "none",
        host: null,
        client: null,
        policy: null,
        draft: null,
      } satisfies TeamStatusResponse);
    }
    return jsonResponse({ error: `Unexpected path: ${path}` }, 404);
  });

  await using _screen = await render(
    <SidebarProvider>
      <TeamSidebarSlot />
    </SidebarProvider>,
    { router: "/" },
  );

  const slot = page.getByTestId("team-sidebar-slot");
  await expect.element(slot).toBeVisible();
  await expect.element(slot.getByText("在线")).not.toBeInTheDocument();

  dispatchTeamStatusChanged(makeHostStatus({ connectedMemberIds: ["m-1", "m-2"] }));

  await expect.element(slot.getByText("2 在线")).toBeVisible();
});

it("supports horizontal roving tabindex on team onboarding tabs", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const path = parseTeamApiPath(input);
    if (path.startsWith("/api/xtwork/team/status")) {
      return jsonResponse({
        protocolVersion: 1,
        mode: "none",
        host: null,
        client: null,
        policy: null,
        draft: null,
      } satisfies TeamStatusResponse);
    }
    return jsonResponse({ error: `Unexpected path: ${path}` }, 404);
  });

  await page.viewport(1440, 960);
  await using _screen = await render(<XtworkTeamView />, { router: "/team" });

  await expect.element(page.getByTestId("xtwork-team-onboarding")).toBeVisible();
  const hostTab = page.getByRole("tab", { name: "托管团队" });
  const joinTab = page.getByRole("tab", { name: "通过链接加入" });

  (hostTab.element() as HTMLElement).focus();
  await userEvent.keyboard("{ArrowRight}");

  await expect.element(joinTab).toHaveAttribute("aria-selected", "true");
  await expect.element(joinTab).toHaveFocus();
  await expect.element(page.getByPlaceholder("粘贴托管者发送的邀请链接")).toBeVisible();
});

it("sends messages optimistically without locking the composer and recovers on retry", async () => {
  let submitCalls = 0;
  let resolveFirstSubmit: ((res: Response) => void) | null = null;
  const hostStatus = makeHostStatus();

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const path = parseTeamApiPath(input);
    if (method === "GET" && path === "/api/xtwork/team/status") {
      return jsonResponse(hostStatus);
    }
    if (method === "GET" && path === "/api/xtwork/team/channels") {
      return jsonResponse({ channels: SAMPLE_CHANNELS });
    }
    if (method === "GET" && path === "/api/xtwork/team/members") {
      return jsonResponse(SAMPLE_MEMBERS);
    }
    if (method === "GET" && path === "/api/xtwork/team/policy") {
      return jsonResponse({ policy: DEFAULT_TEAM_POLICY });
    }
    if (method === "GET" && path === "/api/xtwork/team/host/invites") {
      return jsonResponse({ invites: SAMPLE_INVITES });
    }
    if (method === "GET" && path.startsWith("/api/xtwork/team/channels/ch-general/messages")) {
      return jsonResponse({ messages: SAMPLE_MESSAGES, hasMore: false, oldestSeq: 1, newestSeq: 1 });
    }
    if (method === "GET" && path === "/api/xtwork/team/events") {
      return createOpenSseResponse();
    }
    if (method === "POST" && path === "/api/xtwork/team/channels/ch-general/submit") {
      submitCalls += 1;
      if (submitCalls === 1) {
        return await new Promise<Response>((resolve) => {
          resolveFirstSubmit = resolve;
        });
      }
      const created: TeamMessage = {
        seq: 2,
        id: "msg-2",
        channelId: "ch-general",
        role: "user",
        author: { memberId: "organizer", name: "林小瞳", avatar: null },
        text: "第一条乐观消息",
        attachments: [],
        replyToId: null,
        quote: null,
        sentAtTimeZone: null,
        createdAt: "2026-04-12T09:05:00.000Z",
      };
      return jsonResponse({
        message: created,
        asked: false,
        queued: false,
        reason: "not_addressed",
      });
    }
    return jsonResponse({ error: `Unexpected request: ${method} ${path}` }, 404);
  });

  await page.viewport(1440, 960);
  await using _screen = await render(<XtworkTeamView />, { router: "/team" });

  await expect.element(page.getByTestId("xtwork-team-workspace")).toBeVisible();
  const composer = page.getByPlaceholder(
    "发消息到 #general（Enter 发送，Shift+Enter 换行，支持粘贴截图）",
  );
  await expect.element(composer).toBeVisible();

  await composer.fill("第一条乐观消息");
  await page.getByRole("button", { name: "发送" }).click();

  await expect.element(composer).toHaveValue("");
  await expect.element(composer).not.toBeDisabled();
  await composer.fill("继续草拟第二条");
  await expect.element(composer).toHaveValue("继续草拟第二条");
  await expect.element(page.getByText("发送中")).toBeVisible();

  const firstSubmitResolver = resolveFirstSubmit as ((value: Response) => void) | null;
  firstSubmitResolver?.(jsonResponse({ error: "HTTP 500 Internal Server Error" }, 500));

  await expect.element(page.getByText("发送失败")).toBeVisible();
  await page.getByRole("button", { name: "重试" }).click();

  await expect.element(page.getByText("发送失败")).not.toBeInTheDocument();
  await expect.element(page.getByText("第一条乐观消息")).toBeVisible();
});

it("handles Escape dismissal for reply quote, search, new channel, and host drawer with roving tabs", async () => {
  const hostStatus = makeHostStatus();

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const path = parseTeamApiPath(input);
    if (method === "GET" && path === "/api/xtwork/team/status") {
      return jsonResponse(hostStatus);
    }
    if (method === "GET" && path === "/api/xtwork/team/channels") {
      return jsonResponse({ channels: SAMPLE_CHANNELS });
    }
    if (method === "GET" && path === "/api/xtwork/team/members") {
      return jsonResponse(SAMPLE_MEMBERS);
    }
    if (method === "GET" && path === "/api/xtwork/team/policy") {
      return jsonResponse({ policy: DEFAULT_TEAM_POLICY });
    }
    if (method === "GET" && path === "/api/xtwork/team/host/invites") {
      return jsonResponse({ invites: SAMPLE_INVITES });
    }
    if (method === "GET" && path === "/api/xtwork/team/events") {
      return createOpenSseResponse();
    }
    if (method === "GET" && path.startsWith("/api/xtwork/team/channels/ch-general/messages")) {
      return jsonResponse({ messages: SAMPLE_MESSAGES, hasMore: false, oldestSeq: 1, newestSeq: 1 });
    }
    if (method === "GET" && path.startsWith("/api/xtwork/team/search")) {
      return jsonResponse({ messages: [] });
    }
    return jsonResponse({ error: `Unexpected request: ${method} ${path}` }, 404);
  });

  await page.viewport(1440, 960);
  await using _screen = await render(<XtworkTeamView />, { router: "/team" });

  await expect.element(page.getByTestId("xtwork-team-workspace")).toBeVisible();
  const searchInput = page.getByPlaceholder("搜索频道消息...");
  await searchInput.fill("测试关键词");
  await expect.element(searchInput).toHaveValue("测试关键词");
  await userEvent.keyboard("{Escape}");
  await expect.element(searchInput).toHaveValue("");

  await page.getByRole("button", { name: "新建频道" }).click();
  const newChannelInput = page.getByPlaceholder("频道名称，如 release");
  await expect.element(newChannelInput).toBeVisible();
  (newChannelInput.element() as HTMLElement).focus();
  await userEvent.keyboard("{Escape}");
  await expect.element(newChannelInput).not.toBeInTheDocument();

  await page.getByRole("button", { name: "引用回复" }).click();
  await expect.element(page.getByRole("button", { name: "取消引用" })).toBeVisible();
  const composer = page.getByPlaceholder(
    "发消息到 #general（Enter 发送，Shift+Enter 换行，支持粘贴截图）",
  );
  (composer.element() as HTMLElement).focus();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("button", { name: "取消引用" })).not.toBeInTheDocument();

  await page.getByRole("button", { name: /管理与成员/ }).click();
  const membersTab = page.getByRole("tab", { name: "成员与邀请" });
  const settingsTab = page.getByRole("tab", { name: "策略与连接" });
  await expect.element(membersTab).toBeVisible();
  (membersTab.element() as HTMLElement).focus();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(settingsTab).toHaveAttribute("aria-selected", "true");
  await expect.element(settingsTab).toHaveFocus();

  await userEvent.keyboard("{Escape}");
  await expect.element(membersTab).not.toBeInTheDocument();
});

it("guards clean settings forms, saves relay switch immediately, uses inline armed revoke, and supports AI draft undo toast", async () => {
  let hostStatus = makeHostStatus({
    draft: {
      channelId: "ch-general",
      text: "由小瞳起草的进度回复",
      replyToId: null,
      createdAt: "2026-04-12T10:00:00.000Z",
    },
  });
  let invites = [...SAMPLE_INVITES];
  let policy: TeamPolicy = { ...DEFAULT_TEAM_POLICY };
  let draftClearCalls = 0;
  let draftSaveCalls = 0;
  let revokeCalls = 0;
  let relayPayloads: Array<Record<string, unknown>> = [];

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const path = parseTeamApiPath(input);
    const body =
      typeof init?.body === "string" && init.body.length > 0
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : {};

    if (method === "GET" && path === "/api/xtwork/team/status") {
      return jsonResponse(hostStatus);
    }
    if (method === "GET" && path === "/api/xtwork/team/channels") {
      return jsonResponse({ channels: SAMPLE_CHANNELS });
    }
    if (method === "GET" && path === "/api/xtwork/team/members") {
      return jsonResponse(SAMPLE_MEMBERS);
    }
    if (method === "GET" && path === "/api/xtwork/team/policy") {
      return jsonResponse({ policy });
    }
    if (method === "GET" && path === "/api/xtwork/team/host/invites") {
      return jsonResponse({ invites });
    }
    if (method === "GET" && path === "/api/xtwork/team/events") {
      return createOpenSseResponse();
    }
    if (method === "GET" && path.startsWith("/api/xtwork/team/channels/ch-general/messages")) {
      return jsonResponse({ messages: SAMPLE_MESSAGES, hasMore: false, oldestSeq: 1, newestSeq: 1 });
    }
    if (method === "DELETE" && path === "/api/xtwork/team/drafts?channelId=ch-general") {
      draftClearCalls += 1;
      hostStatus = { ...hostStatus, draft: null };
      return jsonResponse({ cleared: true });
    }
    if (method === "POST" && path === "/api/xtwork/team/drafts") {
      draftSaveCalls += 1;
      const nextDraft = {
        channelId: String(body.channelId ?? "ch-general"),
        text: String(body.text ?? ""),
        replyToId: typeof body.replyToId === "string" ? body.replyToId : null,
        createdAt: "2026-04-12T10:01:00.000Z",
      };
      hostStatus = { ...hostStatus, draft: nextDraft };
      return jsonResponse({ draft: nextDraft });
    }
    if (method === "DELETE" && path === "/api/xtwork/team/host/invites/inv-1") {
      revokeCalls += 1;
      invites = [];
      return jsonResponse({ revoked: true });
    }
    if (method === "POST" && path === "/api/xtwork/team/host/relay") {
      relayPayloads.push(body);
      const nextEnabled = Boolean(body.enabled);
      hostStatus = makeHostStatus({ relayEnabled: nextEnabled });
      return jsonResponse(hostStatus);
    }
    if (method === "POST" && path === "/api/xtwork/team/profile") {
      const nextName = typeof body.name === "string" ? body.name : "林小瞳";
      hostStatus = {
        ...hostStatus,
        host: hostStatus.host ? { ...hostStatus.host, hostName: nextName } : null,
      };
      return jsonResponse(hostStatus);
    }
    return jsonResponse({ error: `Unexpected request: ${method} ${path}` }, 404);
  });

  await page.viewport(1440, 960);
  await using _screen = await render(
    <ToastProvider>
      <XtworkTeamView />
    </ToastProvider>,
    { router: "/team" },
  );

  const composer = page.getByPlaceholder(
    "发消息到 #general（Enter 发送，Shift+Enter 换行，支持粘贴截图）",
  );
  await expect.element(composer).toHaveValue("由小瞳起草的进度回复");

  await page.getByRole("button", { name: "放弃草稿" }).click();
  await expect.poll(() => draftClearCalls).toBe(1);
  await expect.element(composer).toHaveValue("");
  await expect.element(page.getByText("已放弃 AI 回复草稿")).toBeVisible();

  await page.getByRole("region", { name: "Notifications" }).getByRole("button", { name: "撤销" }).click();
  await expect.poll(() => draftSaveCalls).toBe(1);
  await expect.element(composer).toHaveValue("由小瞳起草的进度回复");

  await page.getByRole("button", { name: /管理与成员/ }).click();
  await page.getByTestId("xtwork-team-workspace").getByRole("button", { name: "撤销" }).click();
  await expect.element(page.getByRole("button", { name: "确认撤销" })).toBeVisible();
  await page.getByRole("button", { name: "确认撤销" }).click();
  await expect.poll(() => revokeCalls).toBe(1);
  await expect.element(page.getByText("已撤销邀请链接")).toBeVisible();

  await page.getByRole("tab", { name: "策略与连接" }).click();
  await expect.element(page.getByRole("button", { name: "保存策略" })).toBeDisabled();
  await expect.element(page.getByRole("button", { name: "更新中继配置" })).toBeDisabled();
  await expect.element(page.getByRole("button", { name: "保存资料" })).toBeDisabled();

  await page.getByRole("switch", { name: "启用公网中继" }).click();
  await expect.poll(() => relayPayloads.length).toBe(1);
  expect(relayPayloads[0]).toEqual(expect.objectContaining({ enabled: true }));
  await expect.element(page.getByText("已启用公网中继")).toBeVisible();

  await page.getByPlaceholder("昵称").fill("新主持人");
  const saveProfileBtn = page.getByRole("button", { name: "保存资料" });
  await expect.element(saveProfileBtn).toBeEnabled();
  await saveProfileBtn.click();
  await expect.element(page.getByText("个人资料已更新")).toBeVisible();
  await expect.element(saveProfileBtn).toBeDisabled();
});

const general = SAMPLE_CHANNELS[0]!;
const greeting = SAMPLE_MESSAGES[0]!;
const thread: TeamChannel = {
  ...general,
  id: "shared",
  kind: "thread",
  name: "排期讨论",
  linkedThreadId: "local",
};

function mockTeam(
  options: {
    status?: TeamStatusResponse;
    messages?: readonly TeamMessage[];
    channels?: readonly TeamChannel[];
    handle?: (request: {
      path: string;
      method: string;
      query: URLSearchParams;
      body: Record<string, unknown>;
    }) => Response | undefined;
  } = {},
) {
  const calls: { path: string; method: string; body: Record<string, unknown> }[] = [];
  const status = options.status ?? makeHostStatus();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(parseTeamApiPath(input), location.origin);
    const path = url.pathname.replace("/api/xtwork/team/", "");
    const method = init?.method ?? "GET";
    const body =
      typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    const request = { path, method, query: url.searchParams, body };
    calls.push(request);
    const custom = options.handle?.(request);
    if (custom) return custom;
    switch (path) {
      case "status":
        return jsonResponse(status);
      case "events":
        return createOpenSseResponse();
      case "channels":
        return jsonResponse({ channels: options.channels ?? SAMPLE_CHANNELS });
      case "members":
        return jsonResponse(SAMPLE_MEMBERS);
      case "policy":
        return jsonResponse({ policy: status.policy });
      case "host/invites":
        return jsonResponse({ invites: [] });
      case "shareable-threads":
        return jsonResponse({
          threads: [
            {
              id: "local",
              title: thread.name,
              projectTitle: "工作",
              updatedAt: greeting.createdAt,
              alreadyShared: false,
              sharedChannelId: null,
            },
          ],
        });
      case "channels/share":
        return jsonResponse({ channel: thread });
      case "channels/shared/unshare":
        return jsonResponse({ unshared: true });
      case "channels/ch-general/stop":
        return jsonResponse({ stopped: true });
      case "channels/ch-general/submit":
        return jsonResponse({
          message: { ...greeting, id: "sent", seq: 2, text: body.text, quote: body.quote },
          asked: false,
          queued: false,
          reason: "not_addressed",
        });
      case "audit":
        return jsonResponse({
          entries: [
            {
              id: 7,
              actor: "organizer",
              action: "channel_archived",
              detail: { channelId: general.id },
              ts: greeting.createdAt,
            },
          ],
        });
      default: {
        if (path.endsWith("/messages")) {
          const messages = (options.messages ?? SAMPLE_MESSAGES).filter(
            (item) => path === `channels/${item.channelId}/messages`,
          );
          return jsonResponse({
            messages,
            oldestSeq: messages[0]?.seq ?? null,
            newestSeq: messages.at(-1)?.seq ?? null,
            hasMore: false,
          });
        }
        return jsonResponse({ error: `Unexpected ${method} ${path}` }, 404);
      }
    }
  });
  return calls;
}

function emitTeamEvent(event: TeamWireEvent) {
  const stream = activeStreamControllers.at(-1)!;
  stream.enqueue(new TextEncoder().encode(`event: team\ndata: ${JSON.stringify(event)}\n\n`));
}

async function renderTeam(width = 1280, height = 800) {
  await page.viewport(width, height);
  return render(
    <ToastProvider>
      <div className="flex h-dvh w-full overflow-hidden">
        <XtworkTeamView />
      </div>
    </ToastProvider>,
    { router: "/team" },
  );
}

const button = (name: string | RegExp) =>
  page.getByRole("button", { name, exact: typeof name === "string" });
const composer = () => page.getByPlaceholder(/发消息到/);
const messageRows = () =>
  Array.from(document.querySelectorAll<HTMLElement>("[data-team-message-id]"));

it("starts at the newest 100 messages and prepends beforeSeq without duplicate rows or scroll jumps", async () => {
  const all = Array.from({ length: 120 }, (_, i) => ({
    ...greeting,
    id: `m${i + 1}`,
    seq: i + 1,
    text: `记录 ${i + 1}`,
  }));
  const queries: URLSearchParams[] = [];
  mockTeam({
    channels: [{ ...general, messageCount: 120, lastMessageSeq: 120 }],
    handle: ({ path, query }) => {
      if (!path.endsWith("/messages")) return;
      queries.push(query);
      return query.has("beforeSeq")
        ? jsonResponse({ messages: all.slice(0, 21), hasMore: false, oldestSeq: 1, newestSeq: 21 })
        : jsonResponse({ messages: all.slice(20), hasMore: true, oldestSeq: 21, newestSeq: 120 });
    },
  });
  await using _screen = await renderTeam();
  await expect.poll(() => messageRows().length).toBe(100);
  expect(queries[0]!.get("limit")).toBe("100");
  expect(queries[0]!.has("afterSeq")).toBe(false);
  expect(messageRows().at(-1)?.dataset.teamMessageId).toBe("m120");
  const first = messageRows()[0]!;
  const scroller = first.closest<HTMLElement>(".xtwork-team-scroll")!;
  scroller.scrollTop = 0;
  const top = first.getBoundingClientRect().top;
  await button("加载更早消息").click();
  await expect.poll(() => messageRows().length).toBe(120);
  expect(queries.at(-1)!.get("beforeSeq")).toBe("21");
  expect(messageRows()[0]?.dataset.teamMessageId).toBe("m1");
  expect(Math.abs(first.getBoundingClientRect().top - top)).toBeLessThan(2);
  await expect.element(button("加载更早消息")).not.toBeInTheDocument();
});

it("renames, archives, and restores an active channel without allowing archived sends", async () => {
  const renamed = { ...general, name: "版本发布" };
  const calls = mockTeam({
    channels: [general, thread],
    handle: ({ path, method }) => {
      if (method === "PATCH" && path === "channels/ch-general")
        return jsonResponse({ channel: renamed });
      if (method === "POST" && path.endsWith("/archive"))
        return jsonResponse({ channel: { ...renamed, archivedAt: greeting.createdAt } });
      if (method === "POST" && path.endsWith("/unarchive"))
        return jsonResponse({ channel: renamed });
    },
  });
  await using _screen = await renderTeam();
  await button("重命名 general").click();
  await page.getByPlaceholder("频道名称，如 release").fill(renamed.name);
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByRole("heading", { name: renamed.name })).toBeVisible();
  expect(calls.find((call) => call.method === "PATCH")?.body).toEqual({ name: renamed.name });
  await composer().fill("保留草稿");
  await button("归档 版本发布").click();
  await expect.element(button(/已归档/)).toHaveAttribute("aria-expanded", "true");
  await expect.element(page.getByText("此频道已归档，仅可查看历史消息")).toBeVisible();
  await expect.element(button("发送")).not.toBeInTheDocument();
  await button("恢复频道").click();
  await expect.element(composer()).toHaveValue("保留草稿");
  await expect.element(button("发送")).toBeEnabled();
});

it("shares a local thread and requires a second click to unshare", async () => {
  const calls = mockTeam();
  await using _screen = await renderTeam();
  await button("共享对话").click();
  await expect.element(page.getByText(thread.name)).toBeVisible();
  await button("共享到团队").click();
  await expect.element(page.getByRole("heading", { name: thread.name })).toBeVisible();
  expect(calls.find((request) => request.path === "channels/share")?.body).toEqual({
    threadId: "local",
  });
  await button("取消共享").click();
  expect(calls.some((request) => request.path.endsWith("/unshare"))).toBe(false);
  await button("确认取消共享").click();
  await expect.element(page.getByRole("heading", { name: general.name })).toBeVisible();
  expect(
    calls.filter((request) => request.method === "POST" && request.path.endsWith("/unshare")),
  ).toHaveLength(1);
});

it("renders safe Markdown, streams formatted deltas, and stops generation", async () => {
  const text = [
    "## 计划",
    "",
    "- 第一项",
    "- 第二项",
    "",
    "~~~ts",
    "const answer = 42",
    "~~~",
    "",
    "[官网](https://example.org) [危险](javascript:alert%281%29) [本地](file:///test) [内嵌](data:text/html,abc)",
    "",
    "|名称|数值|",
    "|---|---|",
    "|a|b|",
  ].join("\n");
  const calls = mockTeam({
    messages: [{ ...greeting, role: "assistant", text }],
    channels: [{ ...general, generating: true }],
  });
  await using _screen = await renderTeam();
  await expect.element(button("复制代码")).toBeVisible();
  await expect.element(page.getByRole("heading", { name: "计划" })).toBeVisible();
  const row = messageRows()[0]!;
  expect(row.querySelector("pre code")?.textContent).toContain("const answer = 42");
  expect(row.querySelectorAll("li")).toHaveLength(2);
  expect(row.querySelector("table td")?.textContent).toBe("a");
  expect(row.querySelectorAll("a")).toHaveLength(1);
  const link = page.getByRole("link", { name: "官网" });
  await expect.element(link).toHaveAttribute("target", "_blank");
  await expect.element(link).toHaveAttribute("rel", "noopener noreferrer");
  await expect.element(page.getByText("正在思考回复")).toBeVisible();
  emitTeamEvent({
    type: "team_message_delta",
    timestamp: greeting.createdAt,
    data: { channelId: general.id, messageId: "delta", text: "**正在起草**", done: false },
  });
  await expect
    .poll(() => document.querySelector('[data-xtwork-team-bubble="assistant"] strong')?.textContent)
    .toBe("正在起草");
  await expect.element(button("停止回复")).toBeVisible();
  await button("停止生成").click();
  await expect.element(button("停止回复")).not.toBeInTheDocument();
  expect(
    calls.filter((call) => call.method === "POST" && call.path.endsWith("/stop")),
  ).toHaveLength(1);
});

it("uses Enter to complete a teammate mention, isolating human and AI reply toggles from global Ask AI", async () => {
  const calls = mockTeam({
    messages: [greeting, { ...greeting, id: "ai", role: "assistant", seq: 2, text: "进度正常" }],
  });
  await using _screen = await renderTeam();
  const ask = page.getByRole("checkbox", { name: "问 @小瞳" });
  await composer().fill("@");
  await expect.element(page.getByRole("listbox", { name: "提及" })).toBeVisible();
  await userEvent.keyboard("{ArrowDown}{Enter}");
  await expect.element(composer()).toHaveValue("@陈同学 ");
  expect(calls.some((request) => request.path.endsWith("/submit"))).toBe(false);
  await ask.click();
  await expect.element(ask).toBeChecked();
  await button("引用回复").first().click();
  await expect.element(ask).not.toBeChecked();
  await button("取消引用").click();
  await expect.element(ask).toBeChecked();
  await ask.click();
  await button("引用回复").last().click();
  await expect.element(ask).toBeChecked();
  await userEvent.keyboard("{Escape}");
  await expect.element(ask).not.toBeChecked();
  await composer().fill("@");
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("listbox")).not.toBeInTheDocument();
  await composer().fill("@小");
  await userEvent.keyboard("{Tab}");
  await expect.element(composer()).toHaveValue("@小瞳 ");
});

it("quotes a text selection into the composer and submits only the selected excerpt with the sender zone", async () => {
  const calls = mockTeam();
  await using _screen = await renderTeam();
  await expect.element(page.getByText(greeting.text)).toBeVisible();
  const content = messageRows()[0]!.querySelector("p")!.firstChild!;
  const range = document.createRange();
  range.setStart(content, 2);
  range.setEnd(content, 6);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  await expect.element(button("引用所选")).toBeVisible();
  await button("引用所选").click();
  await expect.element(composer()).toHaveFocus();
  await expect.element(page.getByText(greeting.text.slice(2, 6), { exact: true })).toBeVisible();
  await composer().fill("这部分有问题");
  await button("发送").click();
  await expect
    .poll(() => calls.find((request) => request.path.endsWith("/submit"))?.body)
    .toMatchObject({
      replyToId: greeting.id,
      quote: greeting.text.slice(2, 6),
      sentAtTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
});

it("keeps aliases and notes local, lazy-loads host audit and shares only the selected conversation", async () => {
  const calls = mockTeam({
    messages: [{ ...greeting, author: { memberId: "m-1", name: "陈同学", avatar: null } }],
  });
  await using _screen = await renderTeam();
  await button(/管理与成员/).click();
  await button("设置备注 陈同学").click();
  await expect.element(page.getByText(/仅本地可见/)).toBeVisible();
  await page.getByPlaceholder("成员备注名").fill("设计搭档");
  await button("保存备注").click();
  await expect
    .poll(() => messageRows()[0]?.querySelector("[title='原名 陈同学']")?.textContent)
    .toBe("设计搭档");
  expect(calls.some((request) => request.path === "audit")).toBe(false);
  const tab = page.getByRole("tab", { name: "成员与邀请" });
  (tab.element() as HTMLElement).focus();
  await userEvent.keyboard("{End}");
  await expect.element(page.getByRole("tab", { name: "审计日志" })).toHaveFocus();
  await expect.element(page.getByText(/归档了频道/)).toBeVisible();
  await button("刷新审计日志").click();
  await expect.poll(() => calls.filter((request) => request.path === "audit").length).toBe(2);
  await button("私密侧栏").click();
  await expect.element(tab).not.toBeInTheDocument();
  await expect.element(page.getByText("仅自己可见")).toBeVisible();
  await page.getByRole("textbox", { name: "私人便笺" }).fill("尚未发布的想法");
  await button("关闭侧栏").click();
  await button("私密侧栏").click();
  await expect
    .element(page.getByRole("textbox", { name: "私人便笺" }))
    .toHaveValue("尚未发布的想法");
  await button("共享到团队").click();
  await expect.element(page.getByRole("heading", { name: thread.name })).toBeVisible();
  expect(
    calls.filter((request) => request.method !== "GET").map((request) => request.body),
  ).toEqual([{ threadId: "local" }]);
  expect(JSON.stringify(calls)).not.toMatch(/尚未发布的想法|设计搭档/u);
});

it("shows a host startup error and upgrades the legacy relay address in one request", async () => {
  const online = makeHostStatus({ relayEnabled: true });
  const status = {
    ...online,
    host: {
      ...online.host!,
      running: false,
      hostError: "端口被占用",
      relay: { ...online.host!.relay, legacyRelayCode: true },
    },
  };
  const calls = mockTeam({
    status,
    handle: ({ path }) => (path === "host/relay" ? jsonResponse(online) : undefined),
  });
  await using _screen = await renderTeam();
  await expect.element(page.getByRole("alert")).toHaveTextContent("宿主启动失败，端口被占用");
  await button(/管理与成员/).click();
  await page.getByRole("tab", { name: "策略与连接" }).click();
  await expect
    .element(page.getByRole("tabpanel").getByRole("alert"))
    .toHaveTextContent("宿主启动失败，端口被占用");
  await button("升级中继地址").click();
  await expect.element(button("升级中继地址")).not.toBeInTheDocument();
  expect(
    calls.filter((request) => request.path === "host/relay").map((request) => request.body),
  ).toEqual([{ regenerateCode: true }]);
});

it("preselects Join and focuses the display name when opened with an invitation", async () => {
  mockTeam({ status: { ...makeHostStatus(), mode: "none", host: null, policy: null } });
  const invite = "https://relay.example.org/c/abc#inviteCode";
  await using _screen = await render(<XtworkTeamView initialInviteLink={invite} />, {
    router: `/team?invite=${encodeURIComponent(invite)}`,
  });
  await expect
    .element(page.getByRole("tab", { name: "通过链接加入" }))
    .toHaveAttribute("aria-selected", "true");
  await expect.element(page.getByPlaceholder("粘贴托管者发送的邀请链接")).toHaveValue(invite);
  await expect.element(page.getByPlaceholder("你在团队频道中显示的名字")).toHaveFocus();
});

function clientStatus(state: "connecting" | "connected" | "error"): TeamStatusResponse {
  return {
    ...makeHostStatus(),
    host: null,
    mode: "member",
    client: {
      joined: true,
      teamName: "设计组",
      memberId: "m-1",
      avatar: null,
      name: "陈同学",
      activeUrl: null,
      route: "relay",
      candidateUrls: [],
      state,
      lastError: state === "error" ? "Membership revoked" : null,
      offlineCacheReady: true,
      hostProtocolVersion: 1,
    },
  };
}

it("treats connecting as temporary, then allows sending on reconnect and rejoining after revocation", async () => {
  mockTeam({ status: clientStatus("connecting") });
  await using _screen = await renderTeam();
  await expect.element(page.getByText(/重连中… 连接恢复后/)).toBeVisible();
  await expect.element(button("发送")).toBeDisabled();
  await expect.element(button("重新加入")).not.toBeInTheDocument();
  emitTeamEvent({
    type: "team_status",
    data: clientStatus("connected"),
    timestamp: greeting.createdAt,
  });
  await composer().fill("恢复连接了");
  await expect.element(button("发送")).toBeEnabled();
  await button(/团队信息/).click();
  await expect.element(page.getByRole("tab", { name: "审计日志" })).not.toBeInTheDocument();
  await button("关闭侧栏").click();
  emitTeamEvent({
    type: "team_status",
    data: clientStatus("error"),
    timestamp: greeting.createdAt,
  });
  await expect
    .element(page.getByRole("alert").getByText("成员资格已撤销，请向托管者索取新邀请。"))
    .toBeVisible();
  await expect.element(button("退出团队")).toBeVisible();
  await button("重新加入").click();
  await expect
    .element(page.getByRole("tab", { name: "通过链接加入" }))
    .toHaveAttribute("aria-selected", "true");
});

it("shows different sidebar badges for reconnect, revocation, and a failed host", async () => {
  mockTeam({ status: clientStatus("connecting") });
  await using _screen = await render(
    <SidebarProvider>
      <TeamSidebarSlot />
    </SidebarProvider>,
  );
  const slot = page.getByTestId("team-sidebar-slot");
  await expect.element(slot.getByText("重连中")).toBeVisible();
  dispatchTeamStatusChanged(clientStatus("error"));
  await expect.element(slot.getByText("已撤销")).toBeVisible();
  const host = makeHostStatus();
  dispatchTeamStatusChanged({
    ...host,
    host: { ...host.host!, running: false, hostError: "端口被占用" },
  });
  await expect.element(slot.getByText("异常")).toBeVisible();
});

it("keeps the composer reachable at 390×600 and traps and restores drawer focus", async () => {
  mockTeam();
  await using _screen = await renderTeam(390, 600);
  await composer().fill("多行长草稿\n".repeat(25));
  const send = button("发送");
  const hitTest = () => {
    const node = send.element();
    const rect = node.getBoundingClientRect();
    expect(rect.right).toBeLessThanOrEqual(390);
    expect(rect.bottom).toBeLessThanOrEqual(600);
    expect(
      node.contains(
        document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2),
      ),
    ).toBe(true);
  };
  hitTest();
  await button("展开频道与搜索").click();
  await expect.element(page.getByPlaceholder("搜索频道消息...")).toBeVisible();
  hitTest();
  await button("收起频道与搜索").click();
  const trigger = button(/管理与成员/);
  const node = trigger.element();
  const field = composer().element();
  await trigger.click();
  const drawer = page.getByRole("dialog", { name: "管理与成员" });
  await expect.element(drawer).toHaveFocus();
  expect(node.closest("[inert]")).not.toBeNull();
  expect(field.closest("[inert]")).not.toBeNull();
  await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
  expect(drawer.element().contains(document.activeElement)).toBe(true);
  await userEvent.keyboard("{Tab}");
  await expect.element(button("关闭侧栏")).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(trigger).toHaveFocus();
  expect(field.closest("[inert]")).toBeNull();
  await page.viewport(1100, 750);
  await button("私密侧栏").click();
  await expect.element(page.getByText("仅自己可见")).toBeVisible();
  expect(field.closest("[inert]")).toBeNull();
});

it("deduplicates live global sequences, honors server counts and remembers unpinned channel scroll", async () => {
  const other = { ...general, id: "other", name: "其它", messageCount: 0, lastMessageSeq: 0 };
  const messages = Array.from({ length: 30 }, (_, i) => ({
    ...greeting,
    id: `item-${i}`,
    text: `说明 ${i}`,
    seq: i + 1,
  }));
  const main = { ...general, messageCount: 30, lastMessageSeq: 30 };
  mockTeam({ channels: [main, other], messages });
  await using _screen = await renderTeam();
  await expect.poll(() => messageRows().length).toBe(30);
  const scroller = messageRows()[0]!.closest<HTMLElement>(".xtwork-team-scroll")!;
  scroller.scrollTop = 120;
  await expect.element(page.getByTestId("team-scroll-to-bottom")).toBeVisible();
  const event = {
    type: "team_message_added" as const,
    timestamp: greeting.createdAt,
    data: { ...greeting, seq: 10000, id: "new", text: "实时消息" },
  };
  emitTeamEvent(event);
  emitTeamEvent(event);
  await expect.element(page.getByText("31 条消息")).toBeVisible();
  expect(messageRows()).toHaveLength(31);
  emitTeamEvent({
    type: "team_channels_changed",
    timestamp: greeting.createdAt,
    data: {
      channels: [{ ...main, messageCount: 32, lastMessageSeq: 10000 }, other],
    },
  });
  await expect.element(page.getByText("32 条消息")).toBeVisible();
  await button("其它").click();
  await expect.element(button(/general 2/)).toBeVisible();
  await button(/general 2/).click();
  await expect
    .poll(() => messageRows()[0]?.closest<HTMLElement>(".xtwork-team-scroll")?.scrollTop)
    .toBe(120);
  await page.getByTestId("team-scroll-to-bottom").click();
  await expect.element(page.getByTestId("team-scroll-to-bottom")).not.toBeInTheDocument();
});

it("highlights older search hits across pages and keeps explicit human line breaks", async () => {
  const older = { ...greeting, text: "这里是命中的第一行\n以及第二行" };
  const recent = { ...greeting, seq: 700, id: "recent" };
  mockTeam({
    handle: ({ path, query }) => {
      if (path === "search")
        return jsonResponse({ results: [{ ...older, channelName: general.name }] });
      if (path.endsWith("/messages")) {
        const before = query.get("beforeSeq");
        const item = before === "700" ? older : recent;
        return jsonResponse({
          messages: [item],
          oldestSeq: item.seq,
          newestSeq: item.seq,
          hasMore: !before,
        });
      }
    },
  });
  await using _screen = await renderTeam();
  await page.getByPlaceholder("搜索频道消息...").fill("命中");
  await button(/命中的第一行/).click();
  await expect.poll(() => messageRows()[0]?.dataset.teamMessageId).toBe(older.id);
  const paragraph = messageRows()[0]!.querySelector("p")!;
  expect(getComputedStyle(paragraph).whiteSpace).toBe("pre-wrap");
  expect(paragraph.textContent).toBe(older.text);
});

it("reveals only a new live draft, preserves the textarea on streaming, and suppresses AI in silent mode", async () => {
  const draft = {
    channelId: general.id,
    text: "历史草稿",
    createdAt: greeting.createdAt,
    replyToId: null,
  };
  mockTeam({ status: makeHostStatus({ draft }) });
  await using _screen = await renderTeam();
  await expect.element(composer()).toHaveValue(draft.text);
  const field = composer().element();
  expect(document.querySelector(".xtwork-ai-reveal")).toBeNull();
  await composer().fill("");
  const live = { ...draft, text: "新的实时草稿", createdAt: "2026-04-12T09:01:00.000Z" };
  emitTeamEvent({ type: "team_draft", data: live, timestamp: live.createdAt });
  await expect.element(composer()).toHaveValue(live.text);
  const banner = document.querySelector(".xtwork-ai-reveal");
  expect(banner).not.toBeNull();
  emitTeamEvent({ type: "team_draft", data: live, timestamp: live.createdAt });
  emitTeamEvent({
    type: "team_policy_changed",
    data: { ...DEFAULT_TEAM_POLICY, mode: "silent" },
    timestamp: live.createdAt,
  });
  await expect.element(page.getByRole("checkbox", { name: "问 @小瞳" })).not.toBeInTheDocument();
  expect(composer().element()).toBe(field);
  expect(document.querySelector(".xtwork-ai-reveal")).toBe(banner);
  await composer().fill("@");
  await expect.element(page.getByRole("option", { name: /陈同学/ })).toBeVisible();
  await expect.element(page.getByRole("option", { name: /小瞳/ })).not.toBeInTheDocument();
});
