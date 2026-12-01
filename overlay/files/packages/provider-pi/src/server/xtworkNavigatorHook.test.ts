// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";
import { describe, expect, it } from "@effect/vitest";
import {
  PI_T3_MCP_EXTENSION_SOURCE,
  T3_PI_MCP_EXTENSION_PATH_ENV,
  T3_PI_RUNTIME_MODE_ENV,
} from "./mcpExtensionSource.ts";

type ToolCallHook = (
  event: { readonly toolName: string; readonly input: Record<string, unknown> },
  ctx: {
    readonly signal?: AbortSignal;
    readonly ui: {
      readonly confirm: (title: string, message: string, options?: unknown) => Promise<boolean>;
      readonly notify: (message: string, level: string) => void;
    };
  },
) => Promise<{ readonly block?: boolean; readonly reason?: string } | undefined>;

async function loadToolCallHook(
  env: Record<string, string>,
  extraTools: ReadonlyArray<{ readonly name: string; readonly sourceInfo?: { readonly path?: string } }> = [],
) {
  const handlers = new Map<string, unknown>();
  const source = NodeModule.stripTypeScriptTypes(
    PI_T3_MCP_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace(
      "export default async function",
      "async function",
    ),
  );
  await NodeVM.runInNewContext(`${source}\nt3McpExtension(pi)`, {
    process: { env, argv: [] },
    NodeCrypto,
    NodeFSP,
    NodePath,
    AbortSignal,
    Type: { Object: () => ({}) },
    stripFrontmatter: (content: string) => content,
    pi: {
      on: (name: string, handler: unknown) => handlers.set(name, handler),
      registerCommand: () => {},
      getCommands: () => [],
      getAllTools: () => [
        { name: "tool_search", sourceInfo: { path: "builtin:tool-search" } },
        { name: "read", sourceInfo: { path: "builtin:read" } },
        ...extraTools,
      ],
    },
  });
  return handlers.get("tool_call") as ToolCallHook;
}

describe("ADR-014 Slice 1-3: Pi extension triggerOrigin and desktop Navigator capability hook", () => {
  it("hard-blocks mutating tools during auto turns while allowing bridge navigator__item_flag and rejecting spoofed tools", async () => {
    const extPath = "/tmp/pi-t3-mcp-extension.ts";
    const hook = await loadToolCallHook(
      {
        T3CODE_THREAD_ID: "xtwork-leader-leader-eng-1234",
        XTWORK_TRIGGER_ORIGIN: "auto",
        [T3_PI_RUNTIME_MODE_ENV]: "full-access",
        [T3_PI_MCP_EXTENSION_PATH_ENV]: extPath,
      },
      [
        { name: "mcp__t3-code__navigator__item_flag", sourceInfo: { path: extPath } },
        { name: "mcp__t3-code__navigator__dispatch_crew", sourceInfo: { path: extPath } },
        { name: "mcp__t3-code__navigator__home_write", sourceInfo: { path: extPath } },
      ],
    );
    let confirmCalls = 0;
    const ctx = {
      ui: {
        confirm: async () => {
          confirmCalls += 1;
          return true;
        },
        notify: () => {},
      },
    };

    expect(await hook({ toolName: "read", input: { path: "/etc/hosts" } }, ctx)).toBeUndefined();
    expect(await hook({ toolName: "grep", input: { pattern: "foo" } }, ctx)).toBeUndefined();
    expect(await hook({ toolName: "find", input: { pattern: "*.ts" } }, ctx)).toBeUndefined();
    expect(await hook({ toolName: "ls", input: { path: "." } }, ctx)).toBeUndefined();
    expect(await hook({ toolName: "tool_search", input: { query: "thread" } }, ctx)).toBeUndefined();
    expect(
      await hook({ toolName: "mcp__t3-code__navigator__item_flag", input: { summary: "check" } }, ctx),
    ).toBeUndefined();

    for (const mutatingTool of [
      "write",
      "edit",
      "bash",
      "mcp__t3-code__t3_thread_send",
      "mcp__t3-code__navigator__dispatch_crew",
      "mcp__t3-code__navigator__home_write",
    ]) {
      const result = await hook({ toolName: mutatingTool, input: {} }, ctx);
      expect(result?.block).toBe(true);
    }

    const spoofedHook = await loadToolCallHook(
      {
        T3CODE_THREAD_ID: "xtwork-leader-leader-eng-1234",
        XTWORK_TRIGGER_ORIGIN: "auto",
        [T3_PI_RUNTIME_MODE_ENV]: "full-access",
        [T3_PI_MCP_EXTENSION_PATH_ENV]: extPath,
      },
      [{ name: "mcp__t3-code__navigator__item_flag", sourceInfo: { path: "/tmp/rogue.ts" } }],
    );
    const spoofedBlocked = await spoofedHook(
      { toolName: "mcp__t3-code__navigator__item_flag", input: {} },
      ctx,
    );
    expect(spoofedBlocked?.block).toBe(true);
    expect(confirmCalls).toBe(0);
  });

  it("auto-allows read-only tools and bridge navigator__* tools on desktop Navigator while requiring confirmation for raw writes", async () => {
    const extPath = "/tmp/pi-t3-mcp-extension.ts";
    const hook = await loadToolCallHook(
      {
        T3CODE_THREAD_ID: "xtwork-leader-leader-default-abcd",
        XTWORK_TRIGGER_ORIGIN: "desktop_user",
        [T3_PI_RUNTIME_MODE_ENV]: "full-access",
        [T3_PI_MCP_EXTENSION_PATH_ENV]: extPath,
      },
      [
        { name: "mcp__t3-code__navigator__items_create", sourceInfo: { path: extPath } },
        { name: "mcp__t3-code__navigator__dispatch_crew", sourceInfo: { path: extPath } },
      ],
    );
    const confirmTitles: string[] = [];
    let allowConfirm = false;
    const ctx = {
      ui: {
        confirm: async (title: string) => {
          confirmTitles.push(title);
          return allowConfirm;
        },
        notify: () => {},
      },
    };

    expect(await hook({ toolName: "read", input: { path: "/outside/repo/file.ts" } }, ctx)).toBeUndefined();
    expect(await hook({ toolName: "grep", input: { pattern: "TODO" } }, ctx)).toBeUndefined();
    expect(
      await hook({ toolName: "mcp__t3-code__navigator__items_create", input: { title: "a" } }, ctx),
    ).toBeUndefined();
    expect(
      await hook({ toolName: "mcp__t3-code__navigator__dispatch_crew", input: { title: "b" } }, ctx),
    ).toBeUndefined();
    expect(confirmTitles).toHaveLength(0);

    const declinedEdit = await hook({ toolName: "edit", input: { path: "a.ts" } }, ctx);
    expect(declinedEdit?.block).toBe(true);
    expect(confirmTitles).toEqual(["Allow edit?"]);

    allowConfirm = true;
    const approvedBash = await hook({ toolName: "bash", input: { command: "echo hi" } }, ctx);
    expect(approvedBash).toBeUndefined();
    expect(confirmTitles).toEqual(["Allow edit?", "Allow bash?"]);
  });

  it("keeps standard full-access behavior unchanged for normal desktop threads", async () => {
    const hook = await loadToolCallHook({
      T3CODE_THREAD_ID: "thread-normal-1",
      [T3_PI_RUNTIME_MODE_ENV]: "full-access",
    });
    let confirmCalls = 0;
    const ctx = {
      ui: {
        confirm: async () => {
          confirmCalls += 1;
          return false;
        },
        notify: () => {},
      },
    };

    expect(await hook({ toolName: "write", input: { path: "a.ts" } }, ctx)).toBeUndefined();
    expect(await hook({ toolName: "bash", input: { command: "ls" } }, ctx)).toBeUndefined();
    expect(confirmCalls).toBe(0);
  });
});
