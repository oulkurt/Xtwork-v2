import { describe, expect, it } from "vite-plus/test";
import {
  WORK_THREAD_FORBIDDEN_TOOLS,
  imToolAllowed,
  isNavigatorTaskTool,
  isNavigatorTool,
  type NavigatorMcpCallerRole,
} from "./XtworkImMcp.ts";

describe("XtworkImMcp policy exposure", () => {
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
    expect(check("work_thread", "t3_thread_launch", false)).toBe(false);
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
