import "~/index.css";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { XtworkLegacyImportSection } from "./XtworkLegacyImportSection";

vi.mock("../../environments/primary/desktopAuth", () => ({
  readDesktopPrimaryBearerToken: async () => "test-token",
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("does not auto-scan on mount, distinguishes scan errors from empty results, previews before writing, handles drift, and supports jump and selective retry", async () => {
  const fetchCalls: Array<{ readonly url: string; readonly body: unknown }> = [];
  let sourcesFailOnce = true;
  let executeDriftOnce = true;
  let executeRetryCallCount = 0;
  const openedThreads: string[] = [];
  let openedArchivedCount = 0;

  vi.stubGlobal("desktopBridge", {
    xtwork: true,
    pickFolder: vi.fn(async () => "/tmp/fake-legacy-backup"),
  });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
      fetchCalls.push({ url, body });

      if (url === "/api/xtwork/legacy-import/sources") {
        if (sourcesFailOnce) {
          sourcesFailOnce = false;
          return Response.json({ error: "磁盘暂时不可读" }, { status: 500 });
        }
        return Response.json({
          sources: [
            {
              sourceDir: "/tmp/fake-legacy-backup",
              label: "小瞳 Work（正式版）",
              sourceKind: "xiaotong-work",
              hasConversations: true,
              hasAgentSessions: true,
              chatConversationCount: 2,
              agentSessionCount: 1,
              indexDiagnostics: [],
              calendarEventCount: 0,
              calendarGroupCount: 0,
              tagCount: 0,
              calendarReminderCount: 0,
            },
          ],
        });
      }

      if (url === "/api/xtwork/legacy-import/preview") {
        return Response.json({
          sourceDir: "/tmp/fake-legacy-backup",
          label: "小瞳 Work（正式版）",
          previewFingerprint: executeDriftOnce ? "fp-v1" : "fp-v2",
          targetWorkspace: {
            projectId: "proj-scratch",
            title: "无项目工作区",
            isScratch: true,
            available: true,
          },
          modelStatus: {
            hasConfiguredModel: false,
          },
          indexDiagnostics: [],
          counts: {
            chat: {
              total: 2,
              importable: 2,
              updatable: 0,
              importAsCopy: 0,
              alreadyImported: 0,
              empty: 0,
              corrupted: 0,
              rawLines: 5,
              messages: 4,
              archived: 1,
              pinned: 0,
              withRelationships: 0,
            },
            agent: {
              total: 1,
              importable: 1,
              updatable: 0,
              importAsCopy: 0,
              alreadyImported: 0,
              empty: 0,
              corrupted: 0,
              rawLines: 3,
              messages: 2,
              archived: 0,
              pinned: 1,
              withRelationships: 0,
            },
            attachments: {
              totalReferenced: 2,
              importableImages: 1,
              importableFiles: 1,
              missing: 0,
              blockedExternal: 0,
              oversized: 0,
            },
          },
          sessions: [
            {
              sessionKey: "chat:c1",
              kind: "chat",
              sourceSessionId: "c1",
              title: "日常对话",
              action: "import",
              orphaned: false,
              missingRecordFile: false,
              rawLineCount: 3,
              corruptedLineCount: 0,
              messageCount: 2,
              newMessageCount: 2,
              archived: false,
              pinned: false,
              starred: false,
              hasContextDivider: false,
              attachmentStats: {
                totalReferenced: 1,
                importableImages: 1,
                importableFiles: 0,
                missing: 0,
                blockedExternal: 0,
                oversized: 0,
              },
              warnings: [],
            },
            {
              sessionKey: "chat:c2",
              kind: "chat",
              sourceSessionId: "c2",
              title: "归档对话",
              action: "import",
              orphaned: false,
              missingRecordFile: false,
              rawLineCount: 2,
              corruptedLineCount: 0,
              messageCount: 2,
              newMessageCount: 2,
              archived: true,
              pinned: false,
              starred: false,
              hasContextDivider: false,
              attachmentStats: {
                totalReferenced: 0,
                importableImages: 0,
                importableFiles: 0,
                missing: 0,
                blockedExternal: 0,
                oversized: 0,
              },
              warnings: [],
            },
            {
              sessionKey: "agent:a1",
              kind: "agent",
              sourceSessionId: "a1",
              title: "研究助手",
              action: "import",
              orphaned: false,
              missingRecordFile: false,
              rawLineCount: 3,
              corruptedLineCount: 0,
              messageCount: 2,
              newMessageCount: 2,
              archived: false,
              pinned: true,
              starred: false,
              hasContextDivider: false,
              attachmentStats: {
                totalReferenced: 1,
                importableImages: 0,
                importableFiles: 1,
                missing: 0,
                blockedExternal: 0,
                oversized: 0,
              },
              warnings: [],
            },
          ],
          notMigratedNotes: ["旧版密钥与登录态不会迁移。"],
        });
      }

      if (url === "/api/xtwork/legacy-import/execute") {
        if (executeDriftOnce) {
          executeDriftOnce = false;
          return Response.json(
            { error: "源目录在预览后发生变动，已取消写入。", code: "preview_drifted" },
            { status: 409 },
          );
        }
        executeRetryCallCount += 1;
        if (executeRetryCallCount === 1) {
          return Response.json({
            sourceDir: "/tmp/fake-legacy-backup",
            label: "小瞳 Work（正式版）",
            targetProjectId: "proj-scratch",
            targetProjectTitle: "无项目工作区",
            indexDiagnostics: [],
            summary: {
              total: 3,
              imported: 2,
              updated: 0,
              importedAsCopy: 0,
              skippedExisting: 0,
              skippedEmpty: 0,
              failed: 1,
              messagesImported: 4,
              rawLinesProcessed: 8,
              corruptedLines: 0,
              attachmentsImported: 1,
              attachmentsMissing: 0,
              attachmentsBlockedExternal: 0,
              warningsCount: 0,
            },
            items: [
              {
                sessionKey: "chat:c1",
                kind: "chat",
                sourceSessionId: "c1",
                title: "日常对话",
                status: "imported",
                threadId: "legacy-chat-111",
                archived: false,
                pinned: false,
                messageCount: 2,
                rawLineCount: 3,
                corruptedLineCount: 0,
                attachmentsImported: 1,
                attachmentsMissing: 0,
                attachmentsBlockedExternal: 0,
                warnings: [],
              },
              {
                sessionKey: "chat:c2",
                kind: "chat",
                sourceSessionId: "c2",
                title: "归档对话",
                status: "imported",
                threadId: "legacy-chat-222",
                archived: true,
                pinned: false,
                messageCount: 2,
                rawLineCount: 2,
                corruptedLineCount: 0,
                attachmentsImported: 0,
                attachmentsMissing: 0,
                attachmentsBlockedExternal: 0,
                warnings: [],
              },
              {
                sessionKey: "agent:a1",
                kind: "agent",
                sourceSessionId: "a1",
                title: "研究助手",
                status: "failed",
                archived: false,
                pinned: true,
                messageCount: 0,
                rawLineCount: 3,
                corruptedLineCount: 0,
                attachmentsImported: 0,
                attachmentsMissing: 0,
                attachmentsBlockedExternal: 0,
                warnings: [],
                error: "写入失败可重试",
              },
            ],
            notMigratedNotes: ["旧版密钥与登录态不会迁移。"],
          });
        }
        return Response.json({
          sourceDir: "/tmp/fake-legacy-backup",
          label: "小瞳 Work（正式版）",
          targetProjectId: "proj-scratch",
          targetProjectTitle: "无项目工作区（No project）",
          indexDiagnostics: [],
          summary: {
            total: 1,
            imported: 1,
            updated: 0,
            importedAsCopy: 0,
            skippedExisting: 0,
            skippedEmpty: 0,
            failed: 0,
            messagesImported: 2,
            rawLinesProcessed: 3,
            corruptedLines: 0,
            attachmentsImported: 1,
            attachmentsMissing: 0,
            attachmentsBlockedExternal: 0,
            warningsCount: 0,
          },
          items: [
            {
              sessionKey: "agent:a1",
              kind: "agent",
              sourceSessionId: "a1",
              title: "研究助手",
              status: "imported",
              threadId: "legacy-agent-333",
              archived: false,
              pinned: true,
              messageCount: 2,
              rawLineCount: 3,
              corruptedLineCount: 0,
              attachmentsImported: 1,
              attachmentsMissing: 0,
              attachmentsBlockedExternal: 0,
              warnings: [],
            },
          ],
          notMigratedNotes: ["旧版密钥与登录态不会迁移。"],
        });
      }

      return Response.json({});
    }),
  );

  await using screen = await render(
    <XtworkLegacyImportSection
      onOpenThread={(id) => openedThreads.push(id)}
      onOpenArchived={() => {
        openedArchivedCount += 1;
      }}
    />,
  );

  expect(fetchCalls).toHaveLength(0);
  await expect.element(screen.getByText(/未点击检测前不会读取本机目录/)).toBeVisible();

  await screen.getByRole("button", { name: "检测本机旧版目录" }).click();
  await expect.element(screen.getByText("检测旧版目录失败")).toBeVisible();
  await expect.element(screen.getByText("磁盘暂时不可读")).toBeVisible();

  await screen.getByRole("button", { name: "重试检测" }).click();
  await expect.element(screen.getByText("小瞳 Work（正式版）")).toBeVisible();

  await screen.getByRole("button", { name: "预览并导入对话：小瞳 Work（正式版）" }).click();
  await expect.element(screen.getByText("确认导入旧版对话")).toBeVisible();
  await expect.element(screen.getByText(/当前未配置默认模型/)).toBeVisible();
  await expect.element(screen.getByText(/附件 2 个/)).toBeVisible();
  await expect.element(screen.getByText("查看源目录路径与不会迁移的范围说明")).toBeVisible();

  await screen.getByRole("button", { name: /确认导入（3 条会话）/ }).click();
  await expect.element(screen.getByText("源目录已变动，已取消写入")).toBeVisible();

  await screen.getByRole("button", { name: "刷新预览" }).click();
  await vi.waitFor(() => {
    expect(fetchCalls.filter((c) => c.url === "/api/xtwork/legacy-import/preview").length).toBe(2);
  });

  await screen.getByRole("button", { name: /确认导入（3 条会话）/ }).click();
  await expect.element(screen.getByText("部分对话导入失败（1 条需处理）")).toBeVisible();
  await vi.waitFor(() => {
    expect(document.activeElement?.textContent).toContain("部分对话导入失败");
  });
  await expect.element(screen.getByRole("button", { name: /重试失败项（1）/ })).toBeVisible();

  await screen.getByRole("button", { name: /重试失败项（1）/ }).click();
  await vi.waitFor(() => {
    const lastExec = fetchCalls.filter((c) => c.url === "/api/xtwork/legacy-import/execute").at(-1);
    expect(lastExec?.body).toMatchObject({
      expectedPreviewFingerprint: "fp-v2",
      retrySessionKeys: ["agent:a1"],
    });
  });
  await expect.element(screen.getByText("旧版对话导入完成")).toBeVisible();
  await vi.waitFor(() => {
    expect(document.activeElement?.textContent).toContain("旧版对话导入完成");
  });

  await screen.getByRole("button", { name: "打开对话：研究助手" }).click();
  expect(openedThreads).toEqual(["legacy-agent-333"]);
  expect(openedArchivedCount).toBe(0);
});
