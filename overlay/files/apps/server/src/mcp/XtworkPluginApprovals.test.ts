import { describe, expect, it } from "vite-plus/test";
import { XtworkPluginApprovals } from "./XtworkPluginApprovals.ts";

describe("XtworkPluginApprovals", () => {
  it("resolves pending approval when decided true and emits change events", async () => {
    const approvals = new XtworkPluginApprovals();
    let changes = 0;
    const unsubscribe = approvals.onChange(() => {
      changes += 1;
    });

    const pending = approvals.require({
      threadId: "thread-1",
      runId: "run-1",
      pluginId: "obsidian",
      toolName: "obsidian__write",
      input: { path: "note.md" },
    });

    const listed = approvals.list("thread-1");
    expect(listed).toHaveLength(1);
    expect(listed[0]?.pluginId).toBe("obsidian");
    expect(listed[0]?.toolName).toBe("obsidian__write");
    expect(listed[0]?.runId).toBe("run-1");
    expect(approvals.list("thread-2")).toHaveLength(0);
    expect(changes).toBe(1);

    expect(approvals.decide(listed[0]!.id, true)).toBe(true);
    await expect(pending).resolves.toBeUndefined();
    expect(approvals.list()).toHaveLength(0);
    expect(changes).toBe(2);
    expect(approvals.decide(listed[0]!.id, true)).toBe(false);

    unsubscribe();
  });

  it("rejects when declined or aborted", async () => {
    const approvals = new XtworkPluginApprovals();
    const declined = approvals.require({
      threadId: "thread-1",
      pluginId: "obsidian",
      toolName: "obsidian__write",
      input: { path: "a.md" },
    });
    const req = approvals.list()[0]!;
    expect(approvals.decide(req.id, false)).toBe(true);
    await expect(declined).rejects.toThrow(/declined/u);
    expect(approvals.list()).toHaveLength(0);

    const controller = new AbortController();
    const aborted = approvals.require(
      {
        threadId: "thread-1",
        pluginId: "obsidian",
        toolName: "obsidian__write",
        input: { path: "b.md" },
      },
      controller.signal,
    );
    expect(approvals.list()).toHaveLength(1);
    controller.abort();
    await expect(aborted).rejects.toThrow(/canceled|timed out/u);
    expect(approvals.list()).toHaveLength(0);
  });

  it("rejects when timeout expires", async () => {
    const approvals = new XtworkPluginApprovals(5);
    const pending = approvals.require({
      threadId: "thread-timeout",
      pluginId: "obsidian",
      toolName: "obsidian__write",
      input: { path: "c.md" },
    });
    await expect(pending).rejects.toThrow(/timed out/u);
    expect(approvals.list("thread-timeout")).toHaveLength(0);
  });
});
