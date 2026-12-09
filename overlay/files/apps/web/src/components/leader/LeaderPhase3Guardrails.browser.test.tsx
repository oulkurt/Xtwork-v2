import "~/index.css";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { ProjectId, ProviderInstanceId, ScheduledTaskId, type ScheduledTask } from "@t3tools/contracts";
import { render } from "../../../test/render";
import { LeaderInstructionUpdateCard } from "./LeaderInstructionUpdateCard";
import {
  ScheduledTaskGuardrailControls,
  resetScheduledTaskGuardsForTests,
} from "../settings/ScheduledTaskGuardrailControls";
import type { LeaderInstructionUpdateInfo } from "./leaderTypes";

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
  delete (window as unknown as Record<string, unknown>).desktopBridge;
});

it("previews diff and applies append, revert, and dismiss in LeaderInstructionUpdateCard", async () => {
  await page.viewport(1280, 800);
  const calls: Array<{ url: string; body?: unknown }> = [];
  const updatedRoles: string[] = [];

  const updateInfo: LeaderInstructionUpdateInfo = {
    status: "update_available",
    templateId: "assistant",
    templateLabel: "私人助理",
    templateLabelEn: "Personal Assistant",
    currentVersion: 1,
    latestVersion: 2,
    customized: true,
    currentRole: "我自定义的专属领航员规则",
    recommendedRole: "完整 v2 推荐指令",
    recommendedRoleEn: "Full v2 instructions",
    appendSnippet: "协作规范：遇到阻塞及时提问",
    appendSnippetEn: "Guidelines: mark blocked on ambiguity",
    changelog: "v2 新增后台任务协作与定时任务护栏",
    changelogEn: "v2 adds task and schedule guardrails",
    canRevert: true,
  };

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, body });
    if (url.endsWith("/instructions/apply")) {
      return jsonResponse({
        leader: { id: "leader-default", role: "我自定义的专属领航员规则\n\n协作规范：遇到阻塞及时提问" },
        instructionUpdate: { ...updateInfo, status: "up_to_date" },
      });
    }
    if (url.endsWith("/instructions/revert")) {
      return jsonResponse({
        leader: { id: "leader-default", role: "我自定义的专属领航员规则" },
        instructionUpdate: { ...updateInfo, status: "dismissed", canRevert: false },
      });
    }
    return jsonResponse({ instructionUpdate: { ...updateInfo, status: "dismissed" } });
  });

  await using _screen = await render(
    <LeaderInstructionUpdateCard
      leaderId="leader-default"
      update={updateInfo}
      lang="zh"
      onRoleUpdated={(next) => updatedRoles.push(next)}
    />,
  );

  await expect.element(page.getByTestId("leader-instruction-update-card")).toBeVisible();
  expect(page.getByTestId("leader-instruction-mode-badge").element().textContent).toContain("不会静默覆盖");

  await page.getByTestId("leader-instruction-diff-toggle").click();
  await expect.element(page.getByTestId("leader-instruction-diff-preview")).toBeVisible();
  expect(page.getByTestId("leader-instruction-diff-preview").element().textContent).toContain(
    "我自定义的专属领航员规则",
  );

  await page.getByTestId("leader-instruction-append-btn").click();
  await expect.poll(() => calls.some((c) => c.url.endsWith("/instructions/apply"))).toBe(true);
  expect(calls.find((c) => c.url.endsWith("/instructions/apply"))?.body).toEqual({
    mode: "append",
    lang: "zh",
  });
  expect(updatedRoles[0]).toContain("协作规范");

  await page.getByTestId("leader-instruction-revert-btn").click();
  await expect.poll(() => calls.some((c) => c.url.endsWith("/instructions/revert"))).toBe(true);
  expect(updatedRoles[1]).toBe("我自定义的专属领航员规则");

  await page.getByTestId("leader-instruction-dismiss-btn").click();
  await expect.poll(() => calls.some((c) => c.url.endsWith("/instructions/dismiss"))).toBe(true);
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
