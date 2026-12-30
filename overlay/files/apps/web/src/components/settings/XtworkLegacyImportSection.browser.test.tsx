import "~/index.css";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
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

it("renders project sync groups, re-previews on missing-dir rebind/managed/scratch overrides, and executes assign_project backfill", async () => {
  const previewPayloads: Array<Record<string, unknown>> = [];
  const executePayloads: Array<Record<string, unknown>> = [];
  let previewSeq = 0;

  vi.stubGlobal("desktopBridge", {
    xtwork: true,
    pickFolder: vi.fn(async () => "/Users/test/ReboundProject"),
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
              sourceDir: "/Users/test/.xiaotong-work",
              label: "小瞳 Work（正式版）",
              sourceKind: "xiaotong-work",
              hasConversations: true,
              hasAgentSessions: true,
              chatConversationCount: 1,
              agentSessionCount: 2,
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
        previewSeq += 1;
        previewPayloads.push(body);
        const overrides = Array.isArray(body.projectOverrides)
          ? (body.projectOverrides as Array<{
              readonly workspaceId: string;
              readonly mode: string;
              readonly customPath?: string;
            }>)
          : [];
        const missOverride = overrides.find((item) => item.workspaceId === "ws-missing");
        const missingEffectiveMode =
          missOverride?.mode === "bind_path"
            ? "create_bound"
            : missOverride?.mode === "managed_group"
              ? "managed_group"
              : missOverride?.mode === "keep_scratch"
                ? "keep_scratch"
                : "needs_rebind";
        const missingAssignCount =
          missingEffectiveMode === "create_bound" || missingEffectiveMode === "managed_group"
            ? 1
            : 0;
        const missingTargetTitle =
          missingEffectiveMode === "create_bound" || missingEffectiveMode === "managed_group"
            ? "旧后端项目"
            : "无项目工作区";

        return Response.json({
          sourceDir: "/Users/test/.xiaotong-work",
          label: "小瞳 Work（正式版）",
          previewFingerprint: `fp-proj-v${previewSeq}`,
          targetWorkspace: {
            projectId: "proj-scratch",
            title: "无项目工作区",
            isScratch: true,
            available: true,
          },
          needsScratchWorkspace: false,
          workspaces: [
            {
              workspaceId: "ws-ready",
              name: "前端门户",
              slug: "frontend-portal",
              rootKind: "local",
              originalRootPath: "/Users/test/Projects/frontend-portal",
              rootStatus: "available",
              suggestedMode: "create_bound",
              effectiveMode: "create_bound",
              effectiveTitle: "前端门户",
              effectiveTargetPath: "/Users/test/Projects/frontend-portal",
              sessionCount: 1,
              importCount: 0,
              updateCount: 0,
              assignProjectCount: 1,
              skipExistingCount: 0,
              archivedCount: 0,
            },
            {
              workspaceId: "ws-missing",
              name: "旧后端项目",
              slug: "legacy-backend",
              rootKind: "local",
              originalRootPath: "C:\\OldDisk\\legacy-backend",
              rootStatus: "missing",
              suggestedMode: "needs_rebind",
              effectiveMode: missingEffectiveMode,
              effectiveTitle: "旧后端项目",
              effectiveTargetPath:
                missOverride?.mode === "bind_path"
                  ? missOverride.customPath
                  : missingEffectiveMode === "managed_group"
                    ? "/Users/test/Xtwork-v2/imported-projects/legacy-backend-1234abcd"
                    : undefined,
              sessionCount: 1,
              importCount: 0,
              updateCount: 0,
              assignProjectCount: missingAssignCount,
              skipExistingCount: missingAssignCount === 1 ? 0 : 1,
              archivedCount: 0,
            },
          ],
          modelStatus: { hasConfiguredModel: true },
          indexDiagnostics: [],
          counts: {
            chat: {
              total: 1,
              importable: 0,
              updatable: 0,
              importAsCopy: 0,
              assignableProject: 0,
              alreadyImported: 1,
              empty: 0,
              corrupted: 0,
              rawLines: 2,
              messages: 2,
              archived: 0,
              pinned: 0,
              withRelationships: 0,
            },
            agent: {
              total: 2,
              importable: 0,
              updatable: 0,
              importAsCopy: 0,
              assignableProject: 1 + missingAssignCount,
              alreadyImported: 1 - missingAssignCount,
              empty: 0,
              corrupted: 0,
              rawLines: 6,
              messages: 4,
              archived: 0,
              pinned: 0,
              withRelationships: 0,
            },
            attachments: {
              totalReferenced: 0,
              importableImages: 0,
              importableFiles: 0,
              missing: 0,
              blockedExternal: 0,
              oversized: 0,
            },
          },
          sessions: [
            {
              sessionKey: "agent:a1",
              kind: "agent",
              sourceSessionId: "a1",
              title: "导航栏重构",
              action: "assign_project",
              existingThreadId: "legacy-agent-1",
              workspaceId: "ws-ready",
              workspaceName: "前端门户",
              targetProjectTitle: "前端门户",
              orphaned: false,
              missingRecordFile: false,
              rawLineCount: 3,
              corruptedLineCount: 0,
              messageCount: 2,
              newMessageCount: 0,
              archived: false,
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
              sessionKey: "agent:a2",
              kind: "agent",
              sourceSessionId: "a2",
              title: "接口排查",
              action: missingAssignCount === 1 ? "assign_project" : "skip_existing",
              existingThreadId: "legacy-agent-2",
              workspaceId: "ws-missing",
              workspaceName: "旧后端项目",
              targetProjectTitle: missingTargetTitle,
              orphaned: false,
              missingRecordFile: false,
              rawLineCount: 3,
              corruptedLineCount: 0,
              messageCount: 2,
              newMessageCount: 0,
              archived: false,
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
              sessionKey: "chat:c1",
              kind: "chat",
              sourceSessionId: "c1",
              title: "随手问一句",
              action: "skip_existing",
              existingThreadId: "legacy-chat-1",
              targetProjectTitle: "无项目工作区",
              orphaned: false,
              missingRecordFile: false,
              rawLineCount: 2,
              corruptedLineCount: 0,
              messageCount: 2,
              newMessageCount: 0,
              archived: false,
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
          ],
          notMigratedNotes: ["旧版工作区目录权限不会自动信任或授予。"],
        });
      }

      if (url === "/api/xtwork/legacy-import/execute") {
        executePayloads.push(body);
        return Response.json({
          sourceDir: "/Users/test/.xiaotong-work",
          label: "小瞳 Work（正式版）",
          targetProjectId: "proj-frontend",
          targetProjectTitle: "前端门户",
          syncedProjects: [
            { projectId: "proj-frontend", title: "前端门户", mode: "created_project", sessionCount: 1 },
            { projectId: "proj-backend", title: "旧后端项目", mode: "rebound", sessionCount: 1 },
          ],
          indexDiagnostics: [],
          summary: {
            total: 3,
            imported: 0,
            updated: 0,
            importedAsCopy: 0,
            projectAssigned: 2,
            projectsSynced: 2,
            skippedExisting: 1,
            skippedEmpty: 0,
            failed: 0,
            messagesImported: 0,
            rawLinesProcessed: 8,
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
              title: "导航栏重构",
              status: "project_assigned",
              threadId: "legacy-agent-1",
              projectId: "proj-frontend",
              projectTitle: "前端门户",
              archived: false,
              pinned: false,
              messageCount: 0,
              rawLineCount: 3,
              corruptedLineCount: 0,
              attachmentsImported: 0,
              attachmentsMissing: 0,
              attachmentsBlockedExternal: 0,
              warnings: [],
            },
            {
              sessionKey: "agent:a2",
              kind: "agent",
              sourceSessionId: "a2",
              title: "接口排查",
              status: "project_assigned",
              threadId: "legacy-agent-2",
              projectId: "proj-backend",
              projectTitle: "旧后端项目",
              archived: false,
              pinned: false,
              messageCount: 0,
              rawLineCount: 3,
              corruptedLineCount: 0,
              attachmentsImported: 0,
              attachmentsMissing: 0,
              attachmentsBlockedExternal: 0,
              warnings: [],
            },
            {
              sessionKey: "chat:c1",
              kind: "chat",
              sourceSessionId: "c1",
              title: "随手问一句",
              status: "skipped_existing",
              threadId: "legacy-chat-1",
              archived: false,
              pinned: false,
              messageCount: 0,
              rawLineCount: 2,
              corruptedLineCount: 0,
              attachmentsImported: 0,
              attachmentsMissing: 0,
              attachmentsBlockedExternal: 0,
              warnings: [],
            },
          ],
          notMigratedNotes: ["旧版工作区目录权限不会自动信任或授予。"],
        });
      }

      return Response.json({});
    }),
  );

  await using screen = await render(
    <XtworkLegacyImportSection sectionId="legacy-import-proj-sync" showCalendarAndVaultActions={false} />,
  );

  await screen.getByRole("button", { name: "检测本机旧版目录" }).click();
  await screen.getByRole("button", { name: "预览并导入对话：小瞳 Work（正式版）" }).click();

  await expect.element(screen.getByTestId("legacy-workspace-sync-list")).toBeVisible();
  await expect.element(screen.getByText("→ 1 个项目 + 无项目工作区")).toBeVisible();
  await expect
    .element(screen.getByTestId("legacy-workspace-row-ws-ready").getByText("前端门户"))
    .toBeVisible();
  await expect
    .element(screen.getByTestId("legacy-workspace-row-ws-missing").getByText("目录缺失"))
    .toBeVisible();
  await expect.element(screen.getByRole("button", { name: "确认补全归属（1 条会话）" })).toBeVisible();

  await screen.getByRole("button", { name: "按原名建托管分组：旧后端项目" }).click();
  await expect
    .element(screen.getByTestId("legacy-workspace-row-ws-missing").getByText("托管分组"))
    .toBeVisible();
  await expect.element(screen.getByRole("button", { name: "确认补全归属（2 条会话）" })).toBeVisible();

  await screen.getByRole("button", { name: "归入无项目工作区：旧后端项目" }).click();
  await expect.element(screen.getByRole("button", { name: "确认补全归属（1 条会话）" })).toBeVisible();

  await screen.getByRole("button", { name: "重绑目录：旧后端项目" }).click();
  await expect.element(screen.getByText("→ 2 个项目 + 无项目工作区")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "确认补全归属（2 条会话）" })).toBeVisible();

  expect(previewPayloads.at(-1)?.projectOverrides).toEqual([
    { workspaceId: "ws-missing", mode: "bind_path", customPath: "/Users/test/ReboundProject" },
  ]);

  await screen.getByRole("button", { name: "确认补全归属（2 条会话）" }).click();
  await expect.element(screen.getByText("旧版对话导入完成")).toBeVisible();
  await expect.element(screen.getByText(/同步项目/)).toBeVisible();
  await expect.element(screen.getByText("已补全归属").first()).toBeVisible();
  expect(executePayloads).toHaveLength(1);
  expect(executePayloads[0]?.expectedPreviewFingerprint).toBe(`fp-proj-v${previewSeq}`);
  expect(executePayloads[0]?.projectOverrides).toEqual([
    { workspaceId: "ws-missing", mode: "bind_path", customPath: "/Users/test/ReboundProject" },
  ]);
});

it("deduplicates merged target project count across dialog subtitle and workspace sync header", async () => {
  vi.stubGlobal("desktopBridge", {
    xtwork: true,
    pickFolder: vi.fn(async () => null),
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/xtwork/legacy-import/sources")) {
        return Response.json({
          sources: [
            {
              sourceDir: "/Users/test/.xiaotong-work",
              label: "小瞳 Work（正式版）",
              sourceKind: "xiaotong-work",
              hasConversations: false,
              hasAgentSessions: true,
              chatConversationCount: 0,
              agentSessionCount: 2,
              indexDiagnostics: [],
              calendarEventCount: 0,
              calendarGroupCount: 0,
              tagCount: 0,
              calendarReminderCount: 0,
            },
          ],
        });
      }
      if (url.endsWith("/api/xtwork/legacy-import/preview")) {
        return Response.json({
          sourceDir: "/Users/test/.xiaotong-work",
          label: "小瞳 Work（正式版）",
          previewFingerprint: "fp-merged-dedup-1",
          targetWorkspace: {
            projectId: "proj-scratch",
            title: "无项目工作区",
            isScratch: true,
            available: true,
          },
          needsScratchWorkspace: false,
          workspaces: [
            {
              workspaceId: "ws-merge-a",
              name: "主仓旧工作区 A",
              rootKind: "local",
              originalRootPath: "/Users/test/Projects/shared-repo",
              rootStatus: "available",
              matchedExistingProject: {
                projectId: "proj-shared-1",
                title: "共享目标项目",
                workspaceRoot: "/Users/test/Projects/shared-repo",
              },
              suggestedMode: "reuse_existing",
              effectiveMode: "reuse_existing",
              effectiveTitle: "共享目标项目",
              effectiveTargetPath: "/Users/test/Projects/shared-repo",
              sessionCount: 1,
              importCount: 1,
              updateCount: 0,
              assignProjectCount: 0,
              skipExistingCount: 0,
              archivedCount: 0,
            },
            {
              workspaceId: "ws-merge-b",
              name: "主仓旧工作区 B",
              rootKind: "local",
              originalRootPath: "/Users/test/Projects/shared-repo",
              rootStatus: "available",
              matchedExistingProject: {
                projectId: "proj-shared-1",
                title: "共享目标项目",
                workspaceRoot: "/Users/test/Projects/shared-repo",
              },
              suggestedMode: "reuse_existing",
              effectiveMode: "reuse_existing",
              effectiveTitle: "共享目标项目",
              effectiveTargetPath: "/Users/test/Projects/shared-repo",
              sessionCount: 1,
              importCount: 1,
              updateCount: 0,
              assignProjectCount: 0,
              skipExistingCount: 0,
              archivedCount: 0,
            },
          ],
          modelStatus: { hasConfiguredModel: true },
          indexDiagnostics: [],
          counts: {
            chat: {
              total: 0,
              importable: 0,
              updatable: 0,
              importAsCopy: 0,
              assignableProject: 0,
              alreadyImported: 0,
              empty: 0,
              corrupted: 0,
              rawLines: 0,
              messages: 0,
              archived: 0,
              pinned: 0,
              withRelationships: 0,
            },
            agent: {
              total: 2,
              importable: 2,
              updatable: 0,
              importAsCopy: 0,
              assignableProject: 0,
              alreadyImported: 0,
              empty: 0,
              corrupted: 0,
              rawLines: 4,
              messages: 4,
              archived: 0,
              pinned: 0,
              withRelationships: 0,
            },
            attachments: {
              totalReferenced: 0,
              importableImages: 0,
              importableFiles: 0,
              missing: 0,
              blockedExternal: 0,
              oversized: 0,
            },
          },
          sessions: [
            {
              sessionKey: "agent:m1",
              kind: "agent",
              sourceSessionId: "m1",
              title: "合并会话 A",
              action: "import",
              workspaceId: "ws-merge-a",
              workspaceName: "主仓旧工作区 A",
              targetProjectTitle: "共享目标项目",
              orphaned: false,
              missingRecordFile: false,
              rawLineCount: 2,
              corruptedLineCount: 0,
              messageCount: 2,
              newMessageCount: 2,
              archived: false,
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
              sessionKey: "agent:m2",
              kind: "agent",
              sourceSessionId: "m2",
              title: "合并会话 B",
              action: "import",
              workspaceId: "ws-merge-b",
              workspaceName: "主仓旧工作区 B",
              targetProjectTitle: "共享目标项目",
              orphaned: false,
              missingRecordFile: false,
              rawLineCount: 2,
              corruptedLineCount: 0,
              messageCount: 2,
              newMessageCount: 2,
              archived: false,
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
          ],
          notMigratedNotes: [],
        });
      }
      return Response.json({});
    }),
  );

  await using screen = await render(
    <XtworkLegacyImportSection sectionId="legacy-import-dedup" showCalendarAndVaultActions={false} />,
  );

  await screen.getByRole("button", { name: "检测本机旧版目录" }).click();
  await screen.getByRole("button", { name: "预览并导入对话：小瞳 Work（正式版）" }).click();

  await expect.element(screen.getByText("→ 1 个项目")).toBeVisible();
  await expect.element(screen.getByTestId("legacy-workspace-sync-count")).toHaveTextContent("1 个项目");
});

it("submits execute with keep_scratch override when the last assignable workspace is switched to keep_scratch so reopening no longer prompts backfill", async () => {
  vi.stubGlobal("desktopBridge", {
    xtwork: true,
    pickFolder: vi.fn(async () => null),
  });

  let persistedKeepScratch = false;
  let previewSeq = 0;
  const executePayloads: Array<{
    readonly expectedPreviewFingerprint?: string;
    readonly projectOverrides?: ReadonlyArray<{ readonly workspaceId: string; readonly mode: string }>;
  }> = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/xtwork/legacy-import/sources")) {
        return Response.json({
          sources: [
            {
              sourceDir: "/Users/test/.xiaotong-work",
              label: "小瞳 Work（正式版）",
              sourceKind: "xiaotong-work",
              hasConversations: false,
              hasAgentSessions: true,
              chatConversationCount: 0,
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
      if (url.endsWith("/api/xtwork/legacy-import/preview")) {
        previewSeq += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          readonly projectOverrides?: ReadonlyArray<{ readonly workspaceId: string; readonly mode: string }>;
        };
        const override = body.projectOverrides?.find((item) => item.workspaceId === "ws-last");
        const keepScratchActive = override?.mode === "keep_scratch";
        const effectiveMode = keepScratchActive ? "keep_scratch" : "create_bound";
        const assignable = !persistedKeepScratch && !keepScratchActive ? 1 : 0;
        const alreadyImported = assignable === 0 ? 1 : 0;
        return Response.json({
          sourceDir: "/Users/test/.xiaotong-work",
          label: "小瞳 Work（正式版）",
          previewFingerprint: `fp-keep-scratch-v${previewSeq}`,
          targetWorkspace: {
            projectId: "proj-scratch",
            title: "无项目工作区",
            isScratch: true,
            available: true,
          },
          needsScratchWorkspace: true,
          workspaces: [
            {
              workspaceId: "ws-last",
              name: "最后待补全项目",
              rootKind: "local",
              originalRootPath: "/Users/test/Projects/last-project",
              rootStatus: "available",
              suggestedMode: "create_bound",
              effectiveMode,
              effectiveTitle: keepScratchActive ? "无项目工作区" : "最后待补全项目",
              effectiveTargetPath: keepScratchActive
                ? undefined
                : "/Users/test/Projects/last-project",
              sessionCount: 1,
              importCount: 0,
              updateCount: 0,
              assignProjectCount: assignable,
              skipExistingCount: alreadyImported,
              archivedCount: 0,
            },
          ],
          modelStatus: { hasConfiguredModel: true },
          indexDiagnostics: [],
          counts: {
            chat: {
              total: 0,
              importable: 0,
              updatable: 0,
              importAsCopy: 0,
              assignableProject: 0,
              alreadyImported: 0,
              empty: 0,
              corrupted: 0,
              rawLines: 0,
              messages: 0,
              archived: 0,
              pinned: 0,
              withRelationships: 0,
            },
            agent: {
              total: 1,
              importable: 0,
              updatable: 0,
              importAsCopy: 0,
              assignableProject: assignable,
              alreadyImported,
              empty: 0,
              corrupted: 0,
              rawLines: 2,
              messages: 2,
              archived: 0,
              pinned: 0,
              withRelationships: 0,
            },
            attachments: {
              totalReferenced: 0,
              importableImages: 0,
              importableFiles: 0,
              missing: 0,
              blockedExternal: 0,
              oversized: 0,
            },
          },
          sessions: [
            {
              sessionKey: "agent:s-last",
              kind: "agent",
              sourceSessionId: "s-last",
              title: "最后待补全会话",
              action: assignable === 1 ? "assign_project" : "skip_existing",
              workspaceId: "ws-last",
              workspaceName: "最后待补全项目",
              targetProjectTitle: keepScratchActive || persistedKeepScratch ? "无项目工作区" : "最后待补全项目",
              orphaned: false,
              missingRecordFile: false,
              rawLineCount: 2,
              corruptedLineCount: 0,
              messageCount: 2,
              newMessageCount: 0,
              archived: false,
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
          ],
          notMigratedNotes: [],
        });
      }
      if (url.endsWith("/api/xtwork/legacy-import/execute")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          readonly expectedPreviewFingerprint?: string;
          readonly projectOverrides?: ReadonlyArray<{ readonly workspaceId: string; readonly mode: string }>;
        };
        executePayloads.push(body);
        if (
          body.projectOverrides?.some(
            (item) => item.workspaceId === "ws-last" && item.mode === "keep_scratch",
          )
        ) {
          persistedKeepScratch = true;
        }
        return Response.json({
          sourceDir: "/Users/test/.xiaotong-work",
          label: "小瞳 Work（正式版）",
          targetProjectId: "proj-scratch",
          targetProjectTitle: "无项目工作区",
          summary: {
            total: 1,
            imported: 0,
            updated: 0,
            importedAsCopy: 0,
            projectAssigned: 0,
            projectsSynced: 0,
            skippedExisting: 1,
            skippedEmpty: 0,
            failed: 0,
            messagesImported: 0,
            rawLinesProcessed: 2,
            corruptedLines: 0,
            attachmentsImported: 0,
            attachmentsMissing: 0,
            attachmentsBlockedExternal: 0,
          },
          syncedProjects: [],
          items: [
            {
              sessionKey: "agent:s-last",
              kind: "agent",
              sourceSessionId: "s-last",
              title: "最后待补全会话",
              status: "skipped_existing",
              threadId: "legacy-agent-s-last",
              projectId: "proj-scratch",
              projectTitle: "无项目工作区",
              archived: false,
              pinned: false,
              messageCount: 0,
              rawLineCount: 2,
              corruptedLineCount: 0,
              attachmentsImported: 0,
              attachmentsMissing: 0,
              attachmentsBlockedExternal: 0,
              warnings: [],
            },
          ],
        });
      }
      return Response.json({});
    }),
  );

  await using screen = await render(
    <XtworkLegacyImportSection sectionId="legacy-import-keep-scratch" showCalendarAndVaultActions={false} />,
  );

  await screen.getByRole("button", { name: "检测本机旧版目录" }).click();
  await screen.getByRole("button", { name: "预览并导入对话：小瞳 Work（正式版）" }).click();

  await expect.element(screen.getByRole("button", { name: "确认补全归属（1 条会话）" })).toBeVisible();

  await screen.getByRole("button", { name: "归入无项目工作区：最后待补全项目" }).click();

  const saveButton = screen.getByRole("button", { name: "保存当前选择" });
  await expect.element(saveButton).toBeVisible();
  await expect.element(saveButton).toBeEnabled();
  await saveButton.click();

  expect(executePayloads).toHaveLength(1);
  expect(executePayloads[0]?.projectOverrides).toEqual([
    { workspaceId: "ws-last", mode: "keep_scratch" },
  ]);

  await expect.element(screen.getByText("已保存当前选择")).toBeVisible();
  await screen.getByRole("button", { name: "完成" }).click();

  await screen.getByRole("button", { name: "预览并导入对话：小瞳 Work（正式版）" }).click();
  await expect.element(screen.getByText("所选 1 条会话已导入")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "完成" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "保存当前选择" })).not.toBeInTheDocument();
  expect(executePayloads).toHaveLength(1);
});

it("supports 3-tab wizard keyboard navigation, legacy skill sync with disabled-state inheritance, and grouped file verification", async () => {
  vi.stubGlobal("desktopBridge", {
    xtwork: true,
    pickFolder: vi.fn(async () => null),
  });

  let skillPreviewCalls = 0;
  const skillExecutePayloads: Array<Record<string, unknown>> = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

      if (url === "/api/xtwork/legacy-import/sources") {
        return Response.json({
          sources: [
            {
              sourceDir: "/Users/test/.xiaotong-work",
              label: "小瞳 Work（正式版）",
              sourceKind: "xiaotong-work",
              hasConversations: true,
              hasAgentSessions: false,
              chatConversationCount: 1,
              agentSessionCount: 0,
              skillCount: 2,
              workspaceFilesCount: 3,
              memoryFileCount: 1,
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
          sourceDir: "/Users/test/.xiaotong-work",
          label: "小瞳 Work（正式版）",
          previewFingerprint: "conv-fp-1",
          targetWorkspace: {
            projectId: "proj-scratch",
            title: "无项目工作区",
            isScratch: true,
            available: true,
          },
          modelStatus: { hasConfiguredModel: true },
          indexDiagnostics: [],
          counts: {
            chat: {
              total: 1,
              importable: 1,
              updatable: 0,
              importAsCopy: 0,
              alreadyImported: 0,
              empty: 0,
              corrupted: 0,
              rawLines: 2,
              messages: 2,
              archived: 0,
              pinned: 0,
              withRelationships: 0,
            },
            agent: {
              total: 0,
              importable: 0,
              updatable: 0,
              importAsCopy: 0,
              alreadyImported: 0,
              empty: 0,
              corrupted: 0,
              rawLines: 0,
              messages: 0,
              archived: 0,
              pinned: 0,
              withRelationships: 0,
            },
            attachments: {
              totalReferenced: 2,
              importableImages: 1,
              importableFiles: 0,
              missing: 0,
              blockedExternal: 1,
              oversized: 0,
            },
          },
          sessions: [],
          attachmentVerification: {
            totalReferenced: 2,
            importableImages: 1,
            importableFiles: 0,
            missing: 0,
            empty: 0,
            oversized: 0,
            symlinkBlocked: 0,
            blockedExternal: 1,
            remoteUnloaded: 0,
            unreadable: 0,
            groups: [
              {
                reason: "blocked_external",
                count: 1,
                items: [
                  {
                    sessionKey: "chat:c1",
                    sessionTitle: "需求评审",
                    filename: "design.pdf",
                    reason: "blocked_external",
                    detail: "附件「design.pdf」路径越界，已按安全策略跳过。",
                  },
                ],
              },
            ],
          },
          legacyAssetsSummary: {
            skills: { activeCount: 1, inactiveCount: 1, defaultCount: 0, totalCount: 2 },
            workspaceFiles: [
              {
                workspaceSlug: "proj-a",
                workspaceName: "核心研发",
                relativePath: "agent-workspaces/proj-a/workspace-files",
                fileCount: 3,
                totalBytes: 4096,
              },
            ],
            workspaceFilesTotalCount: 3,
            workspaceFilesTotalBytes: 4096,
            memory: [
              {
                workspaceSlug: "proj-a",
                workspaceName: "核心研发",
                relativePath: "agent-workspaces/proj-a/memory",
                fileCount: 1,
                hasMemoryMd: true,
              },
            ],
            memoryTotalFiles: 1,
            notMigratedAssets: {
              automationCount: 2,
              mcpServerCount: 1,
              hasPlanningDb: true,
              hasVault: true,
            },
          },
          notMigratedNotes: [],
        });
      }

      if (url === "/api/xtwork/skills/import/preview") {
        skillPreviewCalls += 1;
        return Response.json({
          sourceKind: "legacy",
          previewFingerprint: `skill-fp-${skillPreviewCalls}`,
          conflictPolicy: body.conflictPolicy ?? "skip",
          preserveLegacyDisabledState: body.preserveLegacyDisabledState !== false,
          warnings: [],
          candidates: [
            {
              candidateId: "s-active",
              name: "代码审查",
              description: "自动检查变更",
              targetSlug: "skill-aaaaaaaa",
              sourcePath: "/Users/test/.xiaotong-work/agent-workspaces/proj-a/skills/code-review",
              sourceDisplayPath: "agent-workspaces/proj-a/skills/code-review",
              sourceFileName: "SKILL.md",
              originKind: "legacy-active",
              workspaceName: "核心研发",
              workspaceSlug: "proj-a",
              originalEnabled: true,
              companionFileCount: 1,
              encoding: "utf-8",
              status: "ready",
              defaultSelected: true,
              plannedAction: "import",
              plannedSlug: "skill-aaaaaaaa",
              repairs: [],
              warnings: [],
              contentFingerprint: "sfp-1",
            },
            {
              candidateId: "s-inactive",
              name: "legacy-paused",
              description: "旧版已禁用技能",
              targetSlug: "legacy-paused",
              sourcePath: "/Users/test/.xiaotong-work/agent-workspaces/proj-a/skills-inactive/legacy-paused",
              sourceDisplayPath: "agent-workspaces/proj-a/skills-inactive/legacy-paused",
              sourceFileName: "SKILL.md",
              originKind: "legacy-inactive",
              workspaceName: "核心研发",
              workspaceSlug: "proj-a",
              originalEnabled: false,
              companionFileCount: 0,
              encoding: "utf-8",
              status: "ready",
              defaultSelected: true,
              plannedAction: "import",
              plannedSlug: "legacy-paused",
              repairs: [],
              warnings: [],
              contentFingerprint: "sfp-2",
            },
          ],
          summary: {
            total: 2,
            ready: 2,
            needsRepair: 0,
            invalid: 0,
            conflicts: 0,
            selectedDefault: 2,
          },
        });
      }

      if (url === "/api/xtwork/skills/import/execute") {
        skillExecutePayloads.push(body);
        if (skillExecutePayloads.length === 1) {
          return Response.json({
            previewFingerprint: String(body.expectedPreviewFingerprint),
            conflictPolicy: "skip",
            summary: {
              total: 2,
              imported: 1,
              overwritten: 0,
              renamed: 0,
              skipped: 0,
              failed: 1,
            },
            items: [
              {
                candidateId: "s-active",
                name: "代码审查",
                slug: "skill-aaaaaaaa",
                skillId: "personal:skill-aaaaaaaa",
                sourcePath: "agent-workspaces/proj-a/skills/code-review",
                status: "imported",
                warnings: [],
              },
              {
                candidateId: "s-inactive",
                name: "legacy-paused",
                sourcePath: "agent-workspaces/proj-a/skills-inactive/legacy-paused",
                status: "failed",
                reason: "临时写入冲突，请重试。",
                warnings: [],
              },
            ],
          });
        }
        return Response.json({
          previewFingerprint: String(body.expectedPreviewFingerprint),
          conflictPolicy: "skip",
          summary: {
            total: 1,
            imported: 1,
            overwritten: 0,
            renamed: 0,
            skipped: 0,
            failed: 0,
          },
          items: [
            {
              candidateId: "s-inactive",
              name: "legacy-paused",
              slug: "legacy-paused",
              skillId: "personal:legacy-paused",
              sourcePath: "agent-workspaces/proj-a/skills-inactive/legacy-paused",
              status: "imported",
              preservedDisabled: true,
              warnings: [],
            },
          ],
        });
      }

      return Response.json({});
    }),
  );

  await using screen = await render(
    <XtworkLegacyImportSection sectionId="legacy-import-3tab" showCalendarAndVaultActions={false} />,
  );

  await screen.getByRole("button", { name: "检测本机旧版目录" }).click();
  await expect.element(screen.getByText(/技能 2 个/)).toBeVisible();
  await screen.getByRole("button", { name: "预览并导入对话：小瞳 Work（正式版）" }).click();

  const convTab = screen.getByTestId("legacy-wizard-tab-conversations");
  await expect.element(convTab).toBeVisible();
  (convTab.element() as HTMLButtonElement).focus();
  await userEvent.keyboard("{ArrowRight}");

  await expect.element(screen.getByTestId("legacy-wizard-panel-skills")).toBeVisible();
  await expect.element(screen.getByText("原已禁用")).toBeVisible();
  await userEvent.click(screen.getByTestId("legacy-skills-sync-confirm"));

  await expect.element(screen.getByTestId("legacy-skills-report")).toBeVisible();
  await expect.element(screen.getByTestId("legacy-skills-retry-failed")).toBeVisible();
  await userEvent.click(screen.getByTestId("legacy-skills-retry-failed"));
  await expect.element(screen.getByText("已保留禁用")).toBeVisible();
  expect(skillPreviewCalls).toBe(2);
  expect(skillExecutePayloads).toHaveLength(2);
  expect(skillExecutePayloads[0]?.preserveLegacyDisabledState).toBe(true);
  expect(skillExecutePayloads[0]?.expectedPreviewFingerprint).toBe("skill-fp-1");
  expect(skillExecutePayloads[1]?.expectedPreviewFingerprint).toBe("skill-fp-2");
  expect(skillExecutePayloads[1]?.selectedCandidateIds).toEqual(["s-inactive"]);

  await userEvent.click(screen.getByTestId("legacy-wizard-tab-files"));
  await expect.element(screen.getByTestId("legacy-wizard-panel-files")).toBeVisible();
  const extGroup = screen.getByTestId("legacy-attachment-group-blocked_external");
  await expect.element(extGroup).toBeVisible();
  await userEvent.click(extGroup.getByText("外部路径跳过"));
  await expect.element(screen.getByText("design.pdf")).toBeVisible();
  await expect.element(screen.getByText("MEMORY.md")).toBeVisible();
  await expect.element(screen.getByTestId("legacy-files-goto-skills")).toBeVisible();
  await expect.element(screen.getByTestId("legacy-files-goto-plugins")).toBeVisible();
});
