import { describe, expect, it } from "vite-plus/test";
import {
  WORK_THREAD_FORBIDDEN_TOOLS,
  imToolAllowed,
  isNavigatorTool,
  type NavigatorMcpCallerRole,
} from "./XtworkImMcp.ts";

function resolveSeed(fallback: number): number {
  const raw = process.env.XTWORK_PROP_SEED;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed)) return parsed >>> 0;
  }
  return fallback >>> 0;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

describe("XtworkImMcp work-thread and role confinement property tests", () => {
  it("property: work_thread and read_only_work_thread enforce strict confinement across 300 seeded role/tool/listing triples", () => {
    const seed = resolveSeed(0x66001);
    const rng = mulberry32(seed);
    const roles: readonly NavigatorMcpCallerRole[] = [
      "primary_navigator",
      "work_thread",
      "read_only_work_thread",
      "specialist_navigator",
      "legacy_task_thread",
      "ordinary",
      "protected",
      "external",
    ];
    const teamTools = [
      "team__channels_list",
      "team__messages_read",
      "team__messages_search",
      "team__draft_stage",
      "team__send",
    ];
    const imTools = [
      "im__reply",
      "im__send",
      "im__read",
      "im__native_policy",
      "im__memory_read",
    ];
    const navTools = [
      "navigator__workspace_list",
      "navigator__task_dispatch",
      "navigator__task_continue",
      "navigator__task_status",
      "navigator__task_update",
      "navigator__task_handoff",
      "navigator__task_list",
      "navigator__memory_list",
      "navigator__memory_save",
    ];
    const escapeTools = [
      "thread_transfer",
      "thread_send",
      "delete_scheduled_task",
      "run_scheduled_task_now",
      "delegate_task",
      "create_threads",
      "thread_launch",
      "schedule_task",
    ];
    const otherTools = [
      "app__current_time",
      "todo__list",
      "calendar__create",
      "obsidian__write",
      "custom__action",
    ];
    const allTools = [...teamTools, ...imTools, ...navTools, ...escapeTools, ...otherTools];

    for (const requiredForbidden of [
      "thread_transfer",
      "thread_send",
      "delete_scheduled_task",
      "run_scheduled_task_now",
    ]) {
      expect(WORK_THREAD_FORBIDDEN_TOOLS.has(requiredForbidden)).toBe(true);
    }

    for (let iter = 0; iter < 300; iter += 1) {
      const role = pick(rng, roles);
      const tool = pick(rng, allTools);
      const listing = rng() < 0.5;
      const allowed = imToolAllowed("thread-local-1", tool, listing, role === "protected", false, role);

      if (role === "work_thread") {
        if (WORK_THREAD_FORBIDDEN_TOOLS.has(tool) || tool.startsWith("team__") || tool.startsWith("im__")) {
          expect(
            allowed,
            `seed=${seed} iter=${iter} work_thread must deny ${tool} (listing=${listing})`,
          ).toBe(false);
        }
      }

      if (role === "read_only_work_thread") {
        const expected = tool === "navigator__task_update" || tool === "navigator__task_status";
        expect(
          allowed,
          `seed=${seed} iter=${iter} read_only_work_thread mismatch on ${tool} (listing=${listing})`,
        ).toBe(expected);
      }

      if (role === "ordinary" || role === "external") {
        if (tool.startsWith("im__") || isNavigatorTool(tool)) {
          expect(
            allowed,
            `seed=${seed} iter=${iter} ${role} must deny ${tool} (listing=${listing})`,
          ).toBe(false);
        }
      }

      if (role === "protected") {
        if (tool.startsWith("team__") || tool.startsWith("calendar__") || tool.startsWith("obsidian__")) {
          expect(
            allowed,
            `seed=${seed} iter=${iter} protected must deny ${tool} (listing=${listing})`,
          ).toBe(false);
        }
        if (listing && tool === "im__native_policy") {
          expect(allowed, `seed=${seed} iter=${iter} protected must hide im__native_policy on listing`).toBe(false);
        }
      }
    }
  });
});
