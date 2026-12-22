// @effect-diagnostics nodeBuiltinImport:off
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { McpProtocol, McpSchema, McpServer } from "effect/ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpRouter } from "effect/http";
import * as Layer from "effect/Layer";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { XtworkPluginApprovals } from "../mcp/XtworkPluginApprovals.ts";
import * as XtworkPluginMcp from "../mcp/XtworkPluginMcp.ts";
import {
  makeXtworkPlugins,
  XtworkPluginEvents,
  XtworkPlugins,
} from "../mcp/XtworkPluginService.ts";
import { invokeFirstPartyPlanningVaultTool } from "./planningVaultMcp.ts";
import { createPlanningVaultRuntime } from "./planningVaultRuntime.ts";

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const desktopInvocation = {
  environmentId: EnvironmentId.make("env-1"),
  capabilities: new Set(),
  issuedAt: 0,
  requestNamespace: "ns",
  thread: {
    threadId: ThreadId.make("thread-desktop-1"),
    providerSessionId: "sess-1",
    providerInstanceId: ProviderInstanceId.make("pi"),
  },
  client: undefined,
} satisfies McpInvocationContext.McpInvocationScope;

const imInvocation = {
  environmentId: EnvironmentId.make("env-1"),
  capabilities: new Set(),
  issuedAt: 0,
  requestNamespace: "ns",
  thread: {
    threadId: ThreadId.make("xtwork-im-feishu-chat-1"),
    providerSessionId: "sess-im",
    providerInstanceId: ProviderInstanceId.make("pi"),
  },
  client: undefined,
} satisfies McpInvocationContext.McpInvocationScope;

it.effect("registers all 27 first-party Calendar and Obsidian MCP tools with allowAgentWrites and approval gates", () =>
  Effect.gen(function* () {
    const stateDir = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "xtwork-pv-mcp-"))),
      (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
    );
    const events = new XtworkPluginEvents();
    const approvals = new XtworkPluginApprovals();
    const planningVault = yield* Effect.acquireRelease(
      Effect.sync(() => createPlanningVaultRuntime({ stateDir, events })),
      (runtime) => Effect.sync(() => runtime.close()),
    );
    planningVault.vaultService.selectDefaultVault();
    planningVault.vaultService.getFileSystem().writeFile({
      relativePath: "hello.md",
      content: "# Hello Vault",
    });

    const plugins = makeXtworkPlugins({ approvals, events, planningVault });
    const mcpLayer = Layer.mergeAll(XtworkPluginMcp.layer, XtworkPluginMcp.visibilityLayer).pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(Layer.succeed(XtworkPlugins, plugins)),
    );
    const env = yield* Layer.build(mcpLayer);
    const server = Context.get(env, McpServer.McpServer);

    const names = server.tools.map((entry) => entry.tool.name);
    const calendarNames = names.filter((name) => name.startsWith("calendar__"));
    const obsidianNames = names.filter((name) => name.startsWith("obsidian__"));
    expect(calendarNames).toHaveLength(19);
    expect(obsidianNames).toHaveLength(8);

    const callTool = (
      name: string,
      args: Record<string, unknown>,
      invocation: McpInvocationContext.McpInvocationScope = desktopInvocation,
    ) =>
      server.callTool({ name, arguments: args }).pipe(
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      );

    const readRes = yield* callTool("obsidian__read", { relativePath: "hello.md" });
    expect(readRes.isError).toBe(false);
    expect(readRes.structuredContent).toMatchObject({
      relativePath: "hello.md",
      untrustedReference: true,
    });

    const deniedWrite = yield* callTool("obsidian__write", {
      relativePath: "hello.md",
      content: "blocked",
    });
    expect(deniedWrite.isError).toBe(true);
    expect(JSON.stringify(deniedWrite.content)).toContain("allowAgentWrites");

    planningVault.vaultService.updateConfig({ allowAgentWrites: true });
    const allowedWrite = yield* callTool("obsidian__write", {
      relativePath: "hello.md",
      content: "# Updated",
    });
    expect(allowedWrite.isError).toBe(false);

    const now = Date.now();
    const createGroupRes = yield* callTool("calendar__create_group", { name: "团队" });
    expect(createGroupRes.isError).toBe(false);
    const groupId = (createGroupRes.structuredContent as { group: { id: string } }).group.id;

    const createEventRes = yield* callTool("calendar__create", {
      title: "MCP 日程",
      startAt: now,
      endAt: now + 3_600_000,
      groupId,
    });
    expect(createEventRes.isError).toBe(false);

    const deleteGroupFiber = yield* callTool("calendar__delete_group", { id: groupId }).pipe(
      Effect.forkChild,
    );
    yield* Effect.yieldNow;
    const pending = approvals.list("thread-desktop-1");
    expect(pending).toHaveLength(1);
    expect(pending[0]?.toolName).toBe("calendar__delete_group");
    expect(approvals.decide(pending[0]!.id, true)).toBe(true);
    const deleteGroupResult = yield* Fiber.join(deleteGroupFiber);
    expect(deleteGroupResult.isError).toBe(false);

    const imDenied = yield* callTool("calendar__list", {}, imInvocation);
    expect(imDenied.isError).toBe(true);

    const subagentInvocation: McpInvocationContext.McpInvocationScope = {
      ...desktopInvocation,
      thread: {
        ...desktopInvocation.thread,
        subagent: true,
      },
    };
    const eventId = (createEventRes.structuredContent as { event: { id: string } }).event.id;
    const subagentDeleteDenied = yield* callTool(
      "calendar__delete",
      { id: eventId },
      subagentInvocation,
    );
    expect(subagentDeleteDenied.isError).toBe(true);

    const deleteNoteFiber = yield* callTool("obsidian__delete", {
      relativePath: "hello.md",
    }).pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    const noteApprovals = approvals.list("thread-desktop-1");
    expect(noteApprovals).toHaveLength(1);
    planningVault.vaultService.updateConfig({ allowAgentWrites: false });
    expect(approvals.decide(noteApprovals[0]!.id, true)).toBe(true);
    const deleteNoteResult = yield* Fiber.join(deleteNoteFiber);
    expect(deleteNoteResult.isError).toBe(true);
    expect(JSON.stringify(deleteNoteResult.content)).toContain("allowAgentWrites");

    planningVault.setEnabledState({ obsidianEnabled: false });
    yield* plugins.syncTools();
    const active = XtworkPluginMcp.getActivePluginTools(plugins);
    expect(active.has("obsidian__read")).toBe(false);
    expect(active.has("calendar__list")).toBe(true);
  }).pipe(Effect.scoped),
);

it.effect(
  "encodes calendar MCP HTTP RPC responses with operationKey replay, intentional duplicates, approval, cancel, and cascade cleanup",
  () =>
    Effect.gen(function* () {
      const stateDir = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), "xtwork-pv-mcp-http-"))),
        (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
      );
      const events = new XtworkPluginEvents();
      const approvals = new XtworkPluginApprovals();
      const planningVault = yield* Effect.acquireRelease(
        Effect.sync(() => createPlanningVaultRuntime({ stateDir, events })),
        (runtime) => Effect.sync(() => runtime.close()),
      );
      let planningChangedCount = 0;
      events.subscribe((event) => {
        if (event.event === "planning.changed") planningChangedCount += 1;
      });

      const plugins = makeXtworkPlugins({ approvals, events, planningVault });
      const invocationMiddleware = McpServer.middleware<{
        provides: McpInvocationContext.McpInvocationContext;
      }>()(
        (effect) =>
          Effect.provideService(effect, McpInvocationContext.McpInvocationContext, desktopInvocation),
        { global: true },
      );

      const httpLayer = McpServer.layerHttp({
        name: "test-mcp",
        version: "1.0.0",
        path: "/mcp",
        protocols: [McpProtocol.v2025_06_18],
        registrations: Layer.mergeAll(
          invocationMiddleware,
          XtworkPluginMcp.layer,
          XtworkPluginMcp.visibilityLayer,
        ),
      }).pipe(
        Layer.provide(Layer.succeed(XtworkPlugins, plugins)),
        Layer.provide(NodeHttpPlatform.layer.pipe(Layer.provideMerge(NodeServices.layer))),
      );

      const { handler } = yield* Effect.acquireRelease(
        Effect.sync(() => HttpRouter.toWebHandler(httpLayer, { disableLogger: true })),
        ({ dispose }) => Effect.promise(dispose),
      );

      const baseHeaders = {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": "2025-06-18",
      };

      const initRes = yield* Effect.promise(() =>
        handler(
          new Request("http://t3.test/mcp", {
            method: "POST",
            headers: baseHeaders,
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: { name: "test", version: "1.0.0" },
              },
            }),
          }),
        ),
      );
      expect(initRes.status).toBe(200);
      const sessionId = initRes.headers.get("mcp-session-id")!;

      const rpcCall = async (id: number | string, name: string, args: Record<string, unknown>) => {
        const res = await handler(
          new Request("http://t3.test/mcp", {
            method: "POST",
            headers: { ...baseHeaders, "mcp-session-id": sessionId },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id,
              method: "tools/call",
              params: { name, arguments: args },
            }),
          }),
        );
        expect(res.status).toBe(200);
        return (await res.json()) as {
          readonly error?: { readonly code: number; readonly message: string };
          readonly result?: {
            readonly isError?: boolean;
            readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
            readonly structuredContent?: Record<string, unknown>;
          };
        };
      };

      const emptyList = yield* Effect.promise(() => rpcCall(2, "calendar__list", {}));
      expect(emptyList.error).toBeUndefined();
      expect(emptyList.result?.structuredContent).toEqual({ events: [] });

      const startAt = 1_798_000_000_000;
      const [concurrentA, concurrentB] = yield* Effect.promise(() =>
        Promise.all([
          rpcCall(3, "calendar__create", { title: "产品评审", startAt }),
          rpcCall(3, "calendar__create", { startAt, title: "产品评审" }),
        ]),
      );
      expect(concurrentA.error).toBeUndefined();
      expect(concurrentB.error).toBeUndefined();
      expect(concurrentA.result?.isError).toBe(false);
      expect(concurrentB.result?.isError).toBe(false);
      const firstEvent = concurrentA.result?.structuredContent?.event as {
        id: string;
        title: string;
        updatedAt: number;
      };
      expect((concurrentB.result?.structuredContent?.event as { id: string }).id).toBe(
        firstEvent.id,
      );
      expect(JSON.parse(concurrentA.result!.content[0]!.text!)).toEqual(
        concurrentA.result?.structuredContent,
      );
      expect(planningVault.store.listCalendarEvents()).toHaveLength(1);
      expect(planningChangedCount).toBe(1);

      const conflictReplay = yield* Effect.promise(() =>
        rpcCall(3, "calendar__create", { title: "不同标题", startAt }),
      );
      expect(conflictReplay.error).toBeUndefined();
      expect(conflictReplay.result?.isError).toBe(true);
      expect(planningVault.store.listCalendarEvents()).toHaveLength(1);

      const intentionalDuplicate = yield* Effect.promise(() =>
        rpcCall(4, "calendar__create", { title: "产品评审", startAt }),
      );
      expect(intentionalDuplicate.error).toBeUndefined();
      const secondEvent = intentionalDuplicate.result?.structuredContent?.event as { id: string };
      expect(secondEvent.id).not.toBe(firstEvent.id);
      expect(planningVault.store.listCalendarEvents()).toHaveLength(2);

      const getFirst = yield* Effect.promise(() =>
        rpcCall(5, "calendar__get", { id: firstEvent.id }),
      );
      expect(getFirst.error).toBeUndefined();
      expect((getFirst.result?.structuredContent?.event as { id: string }).id).toBe(firstEvent.id);

      const nonEmptyList = yield* Effect.promise(() => rpcCall(6, "calendar__list", {}));
      expect(nonEmptyList.error).toBeUndefined();
      expect(
        (nonEmptyList.result?.structuredContent?.events as Array<{ id: string }>).map((e) => e.id),
      ).toEqual(expect.arrayContaining([firstEvent.id, secondEvent.id]));

      const updateFirst = yield* Effect.promise(() =>
        rpcCall(7, "calendar__update", {
          id: firstEvent.id,
          title: "产品评审（已更新）",
          notes: "补充议程",
          endAt: startAt + 3_600_000,
          expectedUpdatedAt: firstEvent.updatedAt,
        }),
      );
      expect(updateFirst.error).toBeUndefined();
      expect((updateFirst.result?.structuredContent?.event as { title: string }).title).toBe(
        "产品评审（已更新）",
      );

      const conn = planningVault.store.connectPlanningNativeConnection({
        entity: "calendar",
        target: {
          id: "ext-cal-rw",
          title: "外部日历",
          sourceTitle: "iCloud",
          sourceType: "caldav",
          canWrite: true,
          isCloudBacked: true,
        },
      });
      planningVault.store.applyPlanningNativeConnectionItems(conn.id, [
        {
          calendarItemIdentifier: "ext-item-1",
          title: "外部周会",
          startAt: startAt + 7_200_000,
          endAt: startAt + 10_800_000,
          allDay: false,
          lastModifiedAt: startAt,
        },
      ]);
      const extEvent = planningVault.store
        .listCalendarEvents()
        .find((item) => item.title === "外部周会")!;

      const waitForApproval = (threadId: string) =>
        new Promise<ReturnType<XtworkPluginApprovals["list"]>[number]>((resolve) => {
          const existing = approvals.list(threadId)[0];
          if (existing) {
            resolve(existing);
            return;
          }
          const unsubscribe = approvals.onChange(() => {
            const next = approvals.list(threadId)[0];
            if (next) {
              unsubscribe();
              resolve(next);
            }
          });
        });

      const extDeclinePending = waitForApproval("thread-desktop-1");
      const extDeclinePromise = rpcCall(8, "calendar__update", {
        id: extEvent.id,
        title: "改名外部周会",
      });
      const declinedRequest = yield* Effect.promise(() => extDeclinePending);
      expect(approvals.decide(declinedRequest.id, false)).toBe(true);
      const extDeclined = yield* Effect.promise(() => extDeclinePromise);
      expect(extDeclined.result?.isError).toBe(true);
      expect(planningVault.store.getCalendarEvent(extEvent.id)?.title).toBe("外部周会");

      const extApprovePending = waitForApproval("thread-desktop-1");
      const extApprovePromise = rpcCall(9, "calendar__update", {
        id: extEvent.id,
        title: "改名外部周会",
      });
      const approvedRequest = yield* Effect.promise(() => extApprovePending);
      expect(approvals.decide(approvedRequest.id, true)).toBe(true);
      const extApproved = yield* Effect.promise(() => extApprovePromise);
      expect(extApproved.error).toBeUndefined();
      expect((extApproved.result?.structuredContent?.event as { title: string }).title).toBe(
        "改名外部周会",
      );

      const deleteFirst = yield* Effect.promise(() =>
        rpcCall(10, "calendar__delete", { id: firstEvent.id }),
      );
      expect(deleteFirst.error).toBeUndefined();
      expect(deleteFirst.result?.structuredContent).toEqual({ deleted: true });

      const rawDb = new DatabaseSync(planningVault.store.dbPath, { readOnly: true });
      const remainingKeyRow = rawDb
        .prepare("SELECT COUNT(*) AS count FROM calendar_event_operation_keys WHERE calendar_event_id = ?")
        .get(firstEvent.id) as { count: number };
      rawDb.close();
      expect(remainingKeyRow.count).toBe(0);

      planningVault.setEnabledState({ calendarEnabled: false });
      yield* plugins.syncTools();
      const disabledCreate = yield* Effect.promise(() =>
        rpcCall(11, "calendar__create", { title: "关闭后不应写入", startAt }),
      );
      expect(disabledCreate.error?.code).toBe(-32602);
      expect(
        planningVault.store.listCalendarEvents().some((item) => item.title === "关闭后不应写入"),
      ).toBe(false);
      planningVault.setEnabledState({ calendarEnabled: true });
      yield* plugins.syncTools();

      const canceledResult = yield* Effect.promise(() =>
        invokeFirstPartyPlanningVaultTool(
          planningVault,
          "calendar__create",
          { title: "已取消日程", startAt },
          {
            threadId: "thread-desktop-1",
            operationKey: "op-canceled",
            signal: AbortSignal.abort(),
            requestApproval: async () => undefined,
          },
        ).then(
          () => ({ ok: true as const }),
          (error: Error) => ({ ok: false as const, message: error.message }),
        ),
      );
      expect(canceledResult.ok).toBe(false);
      expect(
        planningVault.store.listCalendarEvents().some((item) => item.title === "已取消日程"),
      ).toBe(false);
    }).pipe(Effect.scoped),
);
