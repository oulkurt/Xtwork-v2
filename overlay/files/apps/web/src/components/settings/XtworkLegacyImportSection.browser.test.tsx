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
  let previewCount = 0;
  let executeDriftOnce = true;
  let executeRetryCallCount = 0;
  let releasePendingRetry: (() => void) | null = null;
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
        previewCount += 1;
        return Response.json({
          sourceDir: "/tmp/fake-legacy-backup",
          label: "小瞳 Work（正式版）",
          previewFingerprint: `fp-v${previewCount}`,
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
        if (executeRetryCallCount === 2) {
          await new Promise<void>((resolvePending) => {
            releasePendingRetry = resolvePending;
          });
          return Response.json(
            {
              error: "旧版目录内容或所选范围在预览后发生变化，已取消写入。请重新预览确认后再导入。",
              code: "preview_drifted",
            },
            { status: 409 },
          );
        }
        if (executeRetryCallCount === 3) {
          return Response.json({
            sourceDir: "/tmp/fake-legacy-backup",
            label: "小瞳 Work（正式版）",
            targetProjectId: "proj-scratch",
            targetProjectTitle: "无项目工作区",
            indexDiagnostics: [],
            summary: {
              total: 1,
              imported: 0,
              updated: 0,
              importedAsCopy: 0,
              skippedExisting: 0,
              skippedEmpty: 0,
              failed: 1,
              messagesImported: 0,
              rawLinesProcessed: 3,
              corruptedLines: 0,
              attachmentsImported: 0,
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
  await expect.element(screen.getByText("导入内容或状态有变化，请刷新预览")).toBeVisible();

  await screen.getByRole("button", { name: "刷新预览" }).click();
  await vi.waitFor(() => {
    expect(fetchCalls.filter((c) => c.url === "/api/xtwork/legacy-import/preview").length).toBe(2);
  });

  await screen.getByRole("checkbox", { name: "包含已归档对话" }).click();
  await vi.waitFor(() => {
    expect(fetchCalls.filter((c) => c.url === "/api/xtwork/legacy-import/preview").length).toBe(3);
  });

  await screen.getByRole("button", { name: /确认导入（3 条会话）/ }).click();
  await expect.element(screen.getByText("部分对话导入失败（1 条需处理）")).toBeVisible();
  await vi.waitFor(() => {
    expect(document.activeElement?.textContent).toContain("部分对话导入失败");
  });
  await expect.element(screen.getByRole("button", { name: /重试失败项（1）/ })).toBeVisible();

  await screen.getByRole("button", { name: /重试失败项（1）/ }).click();
  await vi.waitFor(() => {
    expect(releasePendingRetry).not.toBeNull();
  });
  await expect.element(screen.getByRole("button", { name: "完成" })).toBeDisabled();
  releasePendingRetry!();

  await expect.element(screen.getByText("导入内容或状态有变化，请刷新预览")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "刷新预览" })).toBeVisible();
  expect(screen.container.textContent).not.toContain("重试失败项（1）");
  expect(screen.container.textContent).not.toContain("已成功处理 2 条，仍有 1 条失败");
  await vi.waitFor(() => {
    expect(document.activeElement?.textContent).toContain("刷新预览");
  });

  const execCountBeforeRefresh = fetchCalls.filter(
    (c) => c.url === "/api/xtwork/legacy-import/execute",
  ).length;
  await screen.getByRole("button", { name: "刷新预览" }).click();
  await vi.waitFor(() => {
    expect(fetchCalls.filter((c) => c.url === "/api/xtwork/legacy-import/preview").length).toBe(4);
  });
  expect(screen.container.querySelector('[role="status"]')?.textContent ?? "").toBe("");
  const refreshedPreview = fetchCalls
    .filter((c) => c.url === "/api/xtwork/legacy-import/preview")
    .at(-1);
  expect(refreshedPreview?.body).toMatchObject({
    sourceDir: "/tmp/fake-legacy-backup",
    includeChat: true,
    includeAgent: true,
    includeArchived: false,
  });
  expect(
    fetchCalls.filter((c) => c.url === "/api/xtwork/legacy-import/execute").length,
  ).toBe(execCountBeforeRefresh);
  await expect.element(screen.getByText("确认导入旧版对话")).toBeVisible();

  await screen.getByRole("button", { name: /确认导入（3 条会话）/ }).click();
  await expect.element(screen.getByRole("button", { name: /重试失败项（1）/ })).toBeVisible();

  await screen.getByRole("button", { name: /重试失败项（1）/ }).click();
  await vi.waitFor(() => {
    const lastExec = fetchCalls.filter((c) => c.url === "/api/xtwork/legacy-import/execute").at(-1);
    expect(lastExec?.body).toMatchObject({
      expectedPreviewFingerprint: "fp-v4",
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

it("sends includeCalendarAndVault: false in general settings mode and shows plugin hint when idle or empty", async () => {
  const sourceRequests: Array<Record<string, unknown>> = [];

  vi.stubGlobal("desktopBridge", {
    xtwork: true,
    pickFolder: vi.fn(async () => "/tmp/backup-cal-only"),
  });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/xtwork/legacy-import/sources") {
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        sourceRequests.push(body);
        return Response.json({ sources: [] });
      }
      return Response.json({});
    }),
  );

  await using screen = await render(
    <XtworkLegacyImportSection sectionId="legacy-import" showCalendarAndVaultActions={false} />,
  );

  await expect.element(screen.getByText(/日程和笔记库可在「插件」中导入/)).toBeVisible();
  expect(sourceRequests).toHaveLength(0);

  await screen.getByRole("button", { name: "检测本机旧版目录" }).click();
  await vi.waitFor(() => {
    expect(sourceRequests).toHaveLength(1);
  });
  expect(sourceRequests[0]).toEqual({
    includeDefaultPaths: true,
    includeCalendarAndVault: false,
  });
  await expect
    .element(screen.getByText(/未检测到包含旧版对话或 Agent 记录的小瞳 Work 目录/))
    .toBeVisible();
});

it("surfaces corrupted planning.db errors without faking zero counts and requires manual folder pick for external backup vault paths", async () => {
  const selectVaultCalls: Array<Record<string, unknown>> = [];
  const importVaultCalls: Array<Record<string, unknown>> = [];
  const pickFolder = vi.fn(async () => "/Users/test/UserConfirmedVault");

  vi.stubGlobal("desktopBridge", {
    xtwork: true,
    pickFolder,
  });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url === "/api/xtwork/legacy-import/sources") {
        return Response.json({
          sources: [
            {
              sourceDir: "/Users/test/Backups/legacy-copy",
              label: "手动选择的备份目录",
              sourceKind: "custom",
              hasConversations: false,
              hasAgentSessions: false,
              chatConversationCount: 0,
              agentSessionCount: 0,
              indexDiagnostics: [],
              planningDbPath: "/Users/test/Backups/legacy-copy/planning.db",
              planningDbError: "检测到旧版日程数据库正在变动，请先关闭旧版小瞳 Work 后重试。",
              planningDbErrorCode: "source_unstable",
              calendarEventCount: 0,
              calendarGroupCount: 0,
              tagCount: 0,
              calendarReminderCount: 0,
              vaultConfigPath: "/Users/test/Backups/legacy-copy/vault.json",
              vaultRootPath: "/Users/test/UntrustedExternalDir",
              vaultDisplayName: "UntrustedExternalDir",
              vaultRootOutsideSourceDir: true,
              vaultRequiresManualSelection: true,
            },
          ],
        });
      }
      if (url === "/api/xtwork/vault/config") {
        return Response.json({ configured: false, summary: null });
      }
      if (url === "/api/xtwork/vault/import-electron") {
        importVaultCalls.push(body);
        return Response.json({});
      }
      if (url === "/api/xtwork/vault/select") {
        selectVaultCalls.push(body);
        return Response.json({
          summary: {
            vaultId: "vault-picked",
            displayName: "UserConfirmedVault",
            inboxPath: "小瞳 Work Inbox",
            allowAgentWrites: false,
            configuredAt: 1700000000000,
          },
        });
      }
      return Response.json({});
    }),
  );

  await using screen = await render(
    <XtworkLegacyImportSection sectionId="plugins-electron-import" showCalendarAndVaultActions />,
  );

  await screen.getByRole("button", { name: "检测本机旧版目录" }).click();
  await expect.element(screen.getByText(/日程数据库读取失败/)).toBeVisible();
  await expect
    .element(screen.getByText("检测到旧版日程数据库正在变动，请先关闭旧版小瞳 Work 后重试。"))
    .toBeVisible();
  expect(screen.container.textContent).not.toContain("日程 0 条");
  await expect.element(screen.getByRole("button", { name: /导入日程/ })).toBeDisabled();

  await screen.getByRole("button", { name: /连接笔记库/ }).click();
  await expect.element(screen.getByText("连接已有笔记库文件夹")).toBeVisible();
  await expect.element(screen.getByText("备份指向另一个文件夹，请重新选择")).toBeVisible();
  await expect.element(screen.getByTestId("vault-confirm-root-path")).toHaveTextContent(
    "/Users/test/UntrustedExternalDir",
  );
  expect(screen.getByRole("button", { name: "连接", exact: true }).query()).toBeNull();

  await screen.getByRole("button", { name: "选择本机文件夹" }).click();
  await vi.waitFor(() => {
    expect(selectVaultCalls).toEqual([{ rootPath: "/Users/test/UserConfirmedVault" }]);
  });
  expect(importVaultCalls).toEqual([]);
  await expect.element(screen.getByText(/已只读连接「UserConfirmedVault」/)).toBeVisible();
});
