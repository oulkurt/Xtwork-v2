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
      return jsonResponse({ messages: SAMPLE_MESSAGES });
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
      return jsonResponse({ messages: SAMPLE_MESSAGES });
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
      return jsonResponse({ messages: SAMPLE_MESSAGES });
    }
    if (method === "DELETE" && path === "/api/xtwork/team/drafts") {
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
