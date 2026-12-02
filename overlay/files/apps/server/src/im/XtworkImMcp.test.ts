import { describe, expect, it } from "vite-plus/test";
import { imToolAllowed } from "./XtworkImMcp.ts";

describe("XtworkImMcp policy exposure", () => {
  it("exposes controlled IM tools only inside IM threads", () => {
    expect(imToolAllowed("xtwork-im-dm-thread", "im__reply", true)).toBe(true);
    expect(imToolAllowed("xtwork-im-dm-thread", "im__native_policy", true)).toBe(false);
    expect(imToolAllowed("local-thread", "im__reply", true)).toBe(false);
  });

  it("keeps todo tools, tool_search, and app__current_time available in IM threads", () => {
    expect(imToolAllowed("xtwork-im-group-thread", "todo__list", true)).toBe(true);
    expect(imToolAllowed("xtwork-im-group-thread", "tool_search", true)).toBe(true);
    expect(imToolAllowed("xtwork-im-group-thread", "tool_search", false)).toBe(true);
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
});
