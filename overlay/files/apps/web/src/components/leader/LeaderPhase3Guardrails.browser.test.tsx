import "~/index.css";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { useState } from "react";
import { ProjectId, ProviderInstanceId, ScheduledTaskId, type ScheduledTask } from "@t3tools/contracts";
import { NAVIGATOR_ROLE_TEMPLATES } from "@t3tools/shared/xtworkTeam";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { render } from "../../../test/render";
import { LeaderSidebarSlot } from "./LeaderSidebarSlot";
import {
  resetLeaderDirectorySnapshotForTests,
  setLeaderDirectorySnapshot,
} from "./leaderDirectoryStore";
import {
  NavigatorRoleTemplatePicker,
  applyNavigatorRoleTemplateSelection,
} from "./NavigatorRoleTemplatePicker";
import {
  ScheduledTaskGuardrailControls,
  resetScheduledTaskGuardsForTests,
} from "../settings/ScheduledTaskGuardrailControls";
import {
  DEFAULT_IM_DELEGATION_POLICY,
  type LeaderListItem,
  type NavigatorLang,
  type NavigatorRoleTemplate,
  type NavigatorRoleTemplateId,
} from "./leaderTypes";

vi.mock("../../environments/primary/desktopAuth", () => ({
  readDesktopPrimaryBearerToken: async () => "test-bearer",
}));

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeScheduledTask(id: string, enabled: boolean): ScheduledTask {
  return {
    id: ScheduledTaskId.make(id),
    title: "每日构建巡检",
    prompt: "检查最新构建与测试结果",
    enabled,
    schedule: { type: "interval", everyMs: 900_000 },
    projectId: ProjectId.make("proj-1"),
    threadId: null,
    threadMode: "new_thread",
    workspaceStrategy: { type: "root" },
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    },
    runtimeMode: "approval-required",
    interactionMode: "default",
    createdBy: "agent",
    creationSource: "mcp",
    createdAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:00:00.000Z",
    nextRunAt: null,
    lastRunAt: "2026-12-08T01:00:00.000Z",
    lastRunStatus: "failed",
    lastRunError: "provider timeout",
    runCount: 5,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  resetScheduledTaskGuardsForTests();
  resetLeaderDirectorySnapshotForTests();
  __setClientSettingsForTests({ ...getClientSettings(), language: "zh" });
  delete (window as unknown as Record<string, unknown>).desktopBridge;
});

function TemplatePickerHarness({ initialLang = "zh" }: { readonly initialLang?: NavigatorLang }) {
  const [lang, setLang] = useState<NavigatorLang>(initialLang);
  const [name, setName] = useState("");
  const [role, setRole] = useState("");
  const [autoFilledName, setAutoFilledName] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<NavigatorRoleTemplateId | null>(null);

  const handleSelect = (tpl: NavigatorRoleTemplate) => {
    const next = applyNavigatorRoleTemplateSelection({
      template: tpl,
      lang,
      currentName: name,
      currentRole: role,
      autoFilledName,
      selectedTemplateId: selectedId,
      allowToggleClear: true,
    });
    setName(next.name);
    setAutoFilledName(next.autoFilledName);
    setRole(next.role);
    setSelectedId(next.selectedTemplateId);
  };

  return (
    <div className="w-[320px] space-y-2 p-3">
      <button
        type="button"
        data-testid="picker-lang-toggle"
        onClick={() => setLang((prev) => (prev === "zh" ? "en" : "zh"))}
      >
        {lang}
      </button>
      <input
        data-testid="picker-name"
        value={name}
        onChange={(event) => {
          setName(event.target.value);
          setAutoFilledName(null);
        }}
      />
      <textarea
        data-testid="picker-role"
        value={role}
        onChange={(event) => setRole(event.target.value)}
      />
      <NavigatorRoleTemplatePicker
        lang={lang}
        selectedTemplateId={selectedId}
        onSelect={handleSelect}
        testIdPrefix="picker-template"
      />
    </div>
  );
}

it("renders the exact 7 templates in order with keyboard navigation, narrow-viewport wrapping, localization, and non-destructive prefill", async () => {
  await page.viewport(360, 720);

  await using _screen = await render(<TemplatePickerHarness />);

  const group = page.getByTestId("picker-template-group").element() as HTMLElement;
  const buttons = Array.from(group.querySelectorAll("button"));
  expect(buttons.map((btn) => btn.textContent?.trim())).toEqual([
    "设计师",
    "产品经理",
    "开发者",
    "研究员",
    "运维",
    "规划师",
    "评审员",
  ]);
  expect(group.scrollWidth).toBeLessThanOrEqual(group.clientWidth + 1);

  buttons[0]!.focus();
  buttons[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  expect(document.activeElement).toBe(buttons[1]);
  buttons[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
  expect(document.activeElement).toBe(buttons[6]);
  buttons[6]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
  expect(document.activeElement).toBe(buttons[0]);

  await page.getByTestId("picker-template-designer").click();
  expect((page.getByTestId("picker-name").element() as HTMLInputElement).value).toBe("设计师");
  expect((page.getByTestId("picker-role").element() as HTMLTextAreaElement).value).toBe(
    NAVIGATOR_ROLE_TEMPLATES[0]!.prompt,
  );

  await page.getByTestId("picker-template-developer").click();
  expect((page.getByTestId("picker-name").element() as HTMLInputElement).value).toBe("开发者");
  expect((page.getByTestId("picker-role").element() as HTMLTextAreaElement).value).toBe(
    NAVIGATOR_ROLE_TEMPLATES[2]!.prompt,
  );

  await page.getByTestId("picker-name").fill("自定义名字");
  await page.getByTestId("picker-template-reviewer").click();
  expect((page.getByTestId("picker-name").element() as HTMLInputElement).value).toBe("自定义名字");
  expect((page.getByTestId("picker-role").element() as HTMLTextAreaElement).value).toBe(
    NAVIGATOR_ROLE_TEMPLATES[6]!.prompt,
  );

  await page.getByTestId("picker-lang-toggle").click();
  const enButtons = Array.from(
    (page.getByTestId("picker-template-group").element() as HTMLElement).querySelectorAll("button"),
  );
  expect(enButtons.map((btn) => btn.textContent?.trim())).toEqual([
    "Designer",
    "Product Manager",
    "Developer",
    "Researcher",
    "Operations",
    "Planner",
    "Reviewer",
  ]);
  await page.getByTestId("picker-name").fill("");
  await page.getByTestId("picker-template-ops").click();
  expect((page.getByTestId("picker-name").element() as HTMLInputElement).value).toBe("Operations");
  expect((page.getByTestId("picker-role").element() as HTMLTextAreaElement).value).toBe(
    NAVIGATOR_ROLE_TEMPLATES[4]!.prompt,
  );
});

it("keeps LeaderSidebarSlot create form scrollable and Create/Cancel clickable above sidebar footer across 430/520/620px heights and English narrow sidebar", async () => {
  vi.stubGlobal("desktopBridge", { xtwork: true });
  const chiefItem: LeaderListItem = {
    leader: {
      id: "leader-default",
      name: "小瞳",
      avatar: "wf:v1:doodles:sparkling",
      role: "",
      status: "active",
      pinnedThreadId: "xtwork-leader-default",
      defaultProjectId: null,
      awarenessScope: { kind: "all_local", projectIds: [] },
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
  setLeaderDirectorySnapshot([chiefItem]);

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/leaders/primary")) {
      return jsonResponse({ primaryLeaderId: "leader-default", leader: chiefItem.leader, onboardingRequired: false });
    }
    if (url.endsWith("/leaders")) {
      return jsonResponse({ leaders: [chiefItem] });
    }
    return jsonResponse({});
  });

  {
    await using _screen = await render(
      <div className="flex h-dvh w-[240px] flex-col overflow-hidden border-r border-border bg-sidebar">
        <div className="h-[136px] shrink-0" />
        <div className="shrink-0 px-2">
          <LeaderSidebarSlot
            availableProjects={[{ id: "proj-1", title: "Demo Project" }]}
            onOpenThread={() => undefined}
          />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto" />
        <div
          data-testid="mock-sidebar-footer"
          className="flex h-12 shrink-0 items-center border-t border-border bg-sidebar px-3 text-xs"
        >
          Footer
        </div>
      </div>,
      { router: "/" },
    );

    await page.getByTestId("leader-create-trigger").click();
    await expect.element(page.getByTestId("leader-create-form")).toBeVisible();
    await page.getByTestId("leader-create-template-designer").click();

    for (const height of [430, 520, 620]) {
      await page.viewport(360, height);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

      const form = page.getByTestId("leader-create-form").element() as HTMLElement;
      const footer = page.getByTestId("mock-sidebar-footer").element() as HTMLElement;
      const scrollBody = page.getByTestId("leader-create-scroll-body").element() as HTMLElement;
      const actions = page.getByTestId("leader-create-actions").element() as HTMLElement;
      const createBtn = actions.querySelector('button[type="submit"]') as HTMLButtonElement;
      const cancelBtn = actions.querySelector('button[type="button"]') as HTMLButtonElement;
      const projectSelect = page.getByTestId("leader-create-default-project").element() as HTMLElement;

      const formRect = form.getBoundingClientRect();
      const footerRect = footer.getBoundingClientRect();
      const createRect = createBtn.getBoundingClientRect();
      const cancelRect = cancelBtn.getBoundingClientRect();

      expect(formRect.bottom).toBeLessThanOrEqual(footerRect.top + 1);
      expect(createRect.bottom).toBeLessThanOrEqual(footerRect.top + 1);
      expect(cancelRect.bottom).toBeLessThanOrEqual(footerRect.top + 1);

      const createHit = document.elementFromPoint(
        createRect.left + createRect.width / 2,
        createRect.top + createRect.height / 2,
      );
      const cancelHit = document.elementFromPoint(
        cancelRect.left + cancelRect.width / 2,
        cancelRect.top + cancelRect.height / 2,
      );
      expect(createBtn.contains(createHit)).toBe(true);
      expect(cancelBtn.contains(cancelHit)).toBe(true);

      scrollBody.scrollTop = scrollBody.scrollHeight;
      const selectRect = projectSelect.getBoundingClientRect();
      const bodyRect = scrollBody.getBoundingClientRect();
      expect(selectRect.bottom).toBeLessThanOrEqual(bodyRect.bottom + 2);
      expect(scrollBody.scrollWidth).toBeLessThanOrEqual(scrollBody.clientWidth + 1);
    }
  }

  __setClientSettingsForTests({ ...getClientSettings(), language: "en" });
  await page.viewport(360, 430);
  await using _enScreen = await render(
    <div className="flex h-dvh w-[240px] flex-col overflow-hidden border-r border-border bg-sidebar">
      <div className="h-[136px] shrink-0" />
      <div className="shrink-0 px-2">
        <LeaderSidebarSlot
          availableProjects={[{ id: "proj-1", title: "Demo Project" }]}
          onOpenThread={() => undefined}
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto" />
      <div
        data-testid="mock-sidebar-footer"
        className="flex h-12 shrink-0 items-center border-t border-border bg-sidebar px-3 text-xs"
      >
        Footer
      </div>
    </div>,
    { router: "/" },
  );

  await page.getByTestId("leader-create-trigger").click();
  await expect.element(page.getByTestId("leader-create-form")).toBeVisible();
  const enGroup = page.getByTestId("leader-create-template-group").element() as HTMLElement;
  expect(Array.from(enGroup.querySelectorAll("button")).map((b) => b.textContent?.trim())).toEqual([
    "Designer",
    "Product Manager",
    "Developer",
    "Researcher",
    "Operations",
    "Planner",
    "Reviewer",
  ]);
  expect(enGroup.scrollWidth).toBeLessThanOrEqual(enGroup.clientWidth + 1);
  await page.getByTestId("leader-create-template-ops").click();
  expect((page.getByTestId("leader-create-name").element() as HTMLInputElement).value).toBe("Operations");
  expect((page.getByTestId("leader-create-role").element() as HTMLTextAreaElement).value).toBe(
    NAVIGATOR_ROLE_TEMPLATES[4]!.prompt,
  );
  const enFooter = page.getByTestId("mock-sidebar-footer").element() as HTMLElement;
  const enActions = page.getByTestId("leader-create-actions").element() as HTMLElement;
  const enCreateBtn = enActions.querySelector('button[type="submit"]') as HTMLButtonElement;
  expect(enCreateBtn.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    enFooter.getBoundingClientRect().top + 1,
  );
});

it("renders circuit breaker alert, human-enable gate, reset button, and concurrency selector in ScheduledTaskGuardrailControls", async () => {
  await page.viewport(1280, 800);
  vi.stubGlobal("desktopBridge", { xtwork: true });

  const calls: Array<{ url: string; body?: unknown }> = [];
  let reenabledCount = 0;

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, body });
    if (url.endsWith("/scheduled-tasks/guards")) {
      return jsonResponse({
        guards: [
          {
            taskId: "task-circuit-1",
            concurrencyPolicy: "forbid",
            consecutiveFailures: 5,
            maxConsecutiveFailures: 5,
            circuitOpen: true,
            circuitOpenedAt: "2026-12-08T01:00:00.000Z",
            circuitReason: "Auto-paused after 5 consecutive failures",
            lastSpawnedThreadId: "thread-old-1",
            lastSkippedAt: "2026-12-08T00:45:00.000Z",
            lastSkipReason: "Forbid policy skipped run",
            humanEnableRequired: true,
            updatedAt: "2026-12-08T01:00:00.000Z",
          },
          {
            taskId: "task-agent-2",
            concurrencyPolicy: "forbid",
            consecutiveFailures: 0,
            maxConsecutiveFailures: 5,
            circuitOpen: false,
            circuitOpenedAt: null,
            circuitReason: null,
            lastSpawnedThreadId: null,
            lastSkippedAt: null,
            lastSkipReason: null,
            humanEnableRequired: true,
            updatedAt: "2026-12-08T01:00:00.000Z",
          },
        ],
      });
    }
    if (url.endsWith("/scheduled-tasks/task-agent-2/guard")) {
      return jsonResponse({
        guard: {
          taskId: "task-agent-2",
          concurrencyPolicy: "forbid_unarchived",
          consecutiveFailures: 0,
          maxConsecutiveFailures: 5,
          circuitOpen: false,
          circuitOpenedAt: null,
          circuitReason: null,
          lastSpawnedThreadId: null,
          lastSkippedAt: null,
          lastSkipReason: null,
          humanEnableRequired: true,
          updatedAt: "2026-12-08T01:01:00.000Z",
        },
      });
    }
    return jsonResponse({
      guard: {
        taskId: "task-circuit-1",
        concurrencyPolicy: "forbid",
        consecutiveFailures: 0,
        maxConsecutiveFailures: 5,
        circuitOpen: false,
        circuitOpenedAt: null,
        circuitReason: null,
        lastSpawnedThreadId: "thread-old-1",
        lastSkippedAt: null,
        lastSkipReason: null,
        humanEnableRequired: false,
        updatedAt: "2026-12-08T01:02:00.000Z",
      },
    });
  });

  await using _screen = await render(
    <div>
      <ScheduledTaskGuardrailControls
        task={makeScheduledTask("task-circuit-1", false)}
        disabled={false}
        onEnableTask={() => {
          reenabledCount += 1;
        }}
      />
      <ScheduledTaskGuardrailControls
        task={makeScheduledTask("task-agent-2", false)}
        disabled={false}
        onEnableTask={() => {}}
      />
    </div>,
  );

  await expect.element(page.getByTestId("scheduled-task-circuit-task-circuit-1")).toBeVisible();
  expect(page.getByTestId("scheduled-task-circuit-task-circuit-1").element().textContent).toContain(
    "已自动熔断",
  );
  await expect.element(page.getByTestId("scheduled-task-skipped-task-circuit-1")).toBeVisible();
  await expect.element(page.getByTestId("scheduled-task-human-gate-task-agent-2")).toBeVisible();

  await page.getByTestId("scheduled-task-reset-circuit-task-circuit-1").click();
  await expect.poll(() => calls.some((c) => c.url.endsWith("/scheduled-tasks/task-circuit-1/reset-circuit"))).toBe(
    true,
  );
  expect(reenabledCount).toBe(1);

  await page.getByTestId("scheduled-task-concurrency-task-agent-2").selectOptions("forbid_unarchived");
  await expect.poll(() => calls.some((c) => c.url.endsWith("/scheduled-tasks/task-agent-2/guard"))).toBe(
    true,
  );
  expect(calls.find((c) => c.url.endsWith("/scheduled-tasks/task-agent-2/guard"))?.body).toEqual({
    concurrencyPolicy: "forbid_unarchived",
  });
});
