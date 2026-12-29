import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { describe, expect, it } from "vite-plus/test";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import { getActiveTeamService, makeTeamService, setActiveTeamService } from "../xtwork/teamService.ts";
import {
  WORK_THREAD_FORBIDDEN_TOOLS,
  runTeamTool,
  imToolAllowed,
  isNavigatorTaskTool,
  isNavigatorTool,
  type NavigatorMcpCallerRole,
} from "./XtworkImMcp.ts";

describe("XtworkImMcp policy exposure", () => {
  it("denies team tools during listing and invocation for IM, protected, remote and team AI callers", async () => {
    for (const tool of ["team__channels_list", "team__messages_read", "team__messages_search", "team__draft_stage"] as const) {
      for (const listing of [true, false]) {
        expect(imToolAllowed("desktop", tool, listing, false, false, "ordinary")).toBe(true);
        expect(imToolAllowed("xtwork-im-dm-1", tool, listing, false, false, "ordinary")).toBe(false);
        expect(imToolAllowed("xtwork-team-general", tool, listing, false, false, "ordinary")).toBe(false);
        expect(imToolAllowed("desktop", tool, listing, true, false, "ordinary")).toBe(false);
        expect(imToolAllowed("desktop", tool, listing, false, false, "protected")).toBe(false);
        expect(imToolAllowed("desktop", tool, listing, false, false, "external")).toBe(false);
        expect(imToolAllowed(undefined, tool, listing)).toBe(false);
        expect(imToolAllowed("desktop", "team__send", listing, false)).toBe(false);
      }
      for (const scope of [
        {}, { thread: { threadId: "desktop" } },
        { thread: { threadId: "xtwork-team-general", providerSessionId: "s" } },
        { thread: { threadId: "xtwork-im-dm-1", providerSessionId: "s" } },
        { thread: { threadId: "desktop", providerSessionId: "s" }, client: {} },
        { thread: { threadId: "desktop", providerSessionId: "s" }, protected: true },
        { thread: { threadId: "desktop", providerSessionId: "s" }, imExecution: {} },
      ]) {
        await expect(Effect.runPromise(runTeamTool(scope, tool, {}))).rejects.toThrow(/Forbidden/u);
      }
    }
  });

  it("reads team messages and stages a persistent local draft without posting", async () => {
    const fs = await Effect.runPromise(FileSystem.FileSystem.pipe(Effect.provide(NodeFileSystem.layer)));
    const dir = await Effect.runPromise(fs.makeTempDirectory({ prefix: "xtwork-mcp-team-" }));
    const service = makeTeamService({ stateDir: dir, bindHost: "127.0.0.1", defaultPort: 0 });
    const scope = { thread: { threadId: "desktop", providerSessionId: "s" } };
    const channelId = "general";
    setActiveTeamService(service);
    try {
      expect(await Effect.runPromise(runTeamTool(scope, "team__channels_list", {}))).toEqual({ mode: "none", channels: [] });
      await service.enableHost();
      const other = service.createChannel({ name: "other" });
      service.setChannelArchived(other.id, true);
      const { message } = await service.submitMessage(channelId, { text: "release" });
      expect(await Effect.runPromise(runTeamTool(scope, "team__channels_list", {}))).toMatchObject({
        mode: "host", channels: [{ id: channelId }],
      });
      expect(await Effect.runPromise(runTeamTool(scope, "team__messages_read", { channelId, limit: 1 })))
        .toMatchObject({ messages: [{ text: "release" }] });
      expect(await Effect.runPromise(runTeamTool(scope, "team__messages_search", { query: "release" })))
        .toMatchObject({ messages: [{ id: message.id }] });
      const draft = { channelId, text: "Please review", replyToId: message.id };
      await expect(Effect.runPromise(runTeamTool(scope, "team__draft_stage", { ...draft, send: true }))).rejects.toThrow();
      expect(service.getDraft()).toBeNull();
      expect(await Effect.runPromise(runTeamTool(scope, "team__draft_stage", draft))).toMatchObject({ draft });
      expect(service.getStatus().draft).toMatchObject(draft);
      expect((await service.getMessages(channelId)).messages).toHaveLength(1);
    } finally {
      await service.close();
      await Effect.runPromise(fs.remove(dir, { recursive: true, force: true }));
    }
    expect(getActiveTeamService()).toBeNull();
  });

  it("exposes controlled IM tools only inside IM threads", () => {
    expect(imToolAllowed("xtwork-im-dm-thread", "im__reply", true)).toBe(true);
    expect(imToolAllowed("xtwork-im-dm-thread", "im__native_policy", true)).toBe(false);
    expect(imToolAllowed("local-thread", "im__reply", true)).toBe(false);
  });

  it("keeps todo tools and app__current_time available in IM threads", () => {
    expect(imToolAllowed("xtwork-im-group-thread", "todo__list", true)).toBe(true);
    expect(imToolAllowed("xtwork-im-group-thread", "app__current_time", true)).toBe(true);
    expect(imToolAllowed("xtwork-im-group-thread", "app__current_time", false)).toBe(true);
    expect(imToolAllowed("local-thread", "app__current_time", true)).toBe(true);
  });

  it("disallows calendar and obsidian plugin tools in protected/IM threads", () => {
    expect(imToolAllowed("xtwork-im-dm-thread", "calendar__create", true)).toBe(false);
    expect(imToolAllowed("xtwork-im-group-thread", "calendar__list", false)).toBe(false);
    expect(imToolAllowed("xtwork-im-dm-thread", "obsidian__search", true)).toBe(false);
    expect(imToolAllowed("xtwork-im-group-thread", "obsidian__read", false)).toBe(false);
    expect(imToolAllowed("xtwork-im-group-thread", "obsidian__write", false)).toBe(false);
    expect(imToolAllowed("local-thread", "calendar__create", true, true)).toBe(false);
    expect(imToolAllowed("local-thread", "obsidian__write", false, true)).toBe(false);
    expect(imToolAllowed("local-thread", "calendar__create", true, false)).toBe(true);
    expect(imToolAllowed("local-thread", "obsidian__read", true, false)).toBe(true);
  });

  it("enforces the complete fail-closed permission matrix across all caller roles", () => {
    expect(isNavigatorTaskTool("navigator__workspace_list")).toBe(true);
    expect(isNavigatorTaskTool("navigator__task_dispatch")).toBe(true);
    expect(isNavigatorTaskTool("navigator__task_continue")).toBe(true);
    expect(isNavigatorTaskTool("navigator__task_status")).toBe(true);
    expect(isNavigatorTaskTool("navigator__task_update")).toBe(true);
    expect(isNavigatorTool("navigator__workspace_list")).toBe(true);
    expect(isNavigatorTool("navigator__task_dispatch")).toBe(true);
    expect(isNavigatorTool("navigator__task_continue")).toBe(true);
    expect(isNavigatorTool("navigator__task_status")).toBe(true);

    const check = (role: NavigatorMcpCallerRole, tool: string, listing = true) =>
      imToolAllowed("thread-any", tool, listing, role === "protected", false, role);

    expect(check("primary_navigator", "navigator__workspace_list")).toBe(true);
    expect(check("primary_navigator", "navigator__task_dispatch")).toBe(true);
    expect(check("primary_navigator", "navigator__task_continue")).toBe(true);
    expect(check("primary_navigator", "navigator__task_status")).toBe(true);
    expect(check("primary_navigator", "navigator__task_update")).toBe(false);
    expect(check("primary_navigator", "navigator__task_handoff")).toBe(false);
    expect(check("primary_navigator", "im__reply")).toBe(false);

    expect(check("work_thread", "navigator__workspace_list")).toBe(false);
    expect(check("work_thread", "navigator__task_dispatch")).toBe(false);
    expect(check("work_thread", "navigator__task_continue")).toBe(false);
    expect(check("work_thread", "navigator__task_status")).toBe(true);
    expect(check("work_thread", "navigator__task_update")).toBe(true);
    expect(check("work_thread", "navigator__task_list")).toBe(false);
    expect(check("work_thread", "navigator__task_handoff")).toBe(false);
    expect(check("read_only_work_thread", "navigator__task_continue")).toBe(false);
    expect(check("read_only_work_thread", "navigator__task_dispatch")).toBe(false);
    expect(check("read_only_work_thread", "navigator__task_status")).toBe(true);
    expect(check("read_only_work_thread", "navigator__task_update")).toBe(true);
    for (const recursiveTool of WORK_THREAD_FORBIDDEN_TOOLS) {
      expect(check("work_thread", recursiveTool, true)).toBe(false);
      expect(check("work_thread", recursiveTool, false)).toBe(false);
    }
    expect(check("work_thread", "delegate_task", false)).toBe(false);
    expect(check("work_thread", "create_threads", false)).toBe(false);
    expect(check("work_thread", ProjectToolkit.tools.thread_launch.name, true)).toBe(false);
    expect(check("work_thread", ProjectToolkit.tools.thread_launch.name, false)).toBe(false);
    expect(check("work_thread", "schedule_task", false)).toBe(false);

    expect(check("specialist_navigator", "navigator__workspace_list")).toBe(false);
    expect(check("specialist_navigator", "navigator__task_dispatch")).toBe(false);
    expect(check("specialist_navigator", "navigator__task_continue")).toBe(false);
    expect(check("specialist_navigator", "navigator__task_status")).toBe(true);
    expect(check("specialist_navigator", "navigator__task_update")).toBe(true);
    expect(check("specialist_navigator", "navigator__task_list")).toBe(true);
    expect(check("legacy_task_thread", "navigator__task_continue")).toBe(false);

    for (const deniedRole of ["ordinary", "protected", "external"] as const) {
      expect(check(deniedRole, "navigator__workspace_list")).toBe(false);
      expect(check(deniedRole, "navigator__task_dispatch")).toBe(false);
      expect(check(deniedRole, "navigator__task_continue")).toBe(false);
      expect(check(deniedRole, "navigator__task_status")).toBe(false);
      expect(check(deniedRole, "navigator__task_update")).toBe(false);
      expect(check(deniedRole, "navigator__task_list")).toBe(false);
      expect(check(deniedRole, "navigator__task_handoff")).toBe(false);
    }

    expect(check("protected", "navigator__memory_list")).toBe(true);
    expect(check("protected", "im__reply")).toBe(true);
    expect(check("protected", "im__native_policy", true)).toBe(false);
    expect(check("protected", "im__native_policy", false)).toBe(true);
    expect(check("external", "navigator__memory_list")).toBe(false);
    expect(check("ordinary", "navigator__memory_list")).toBe(false);
  });
});
