// @effect-diagnostics nodeBuiltinImport:off
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { McpSchema, McpServer } from "effect/ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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

    const subagentInvocation = {
      ...desktopInvocation,
      thread: {
        ...desktopInvocation.thread!,
        subagent: true,
      },
    } as unknown as McpInvocationContext.McpInvocationScope;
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
