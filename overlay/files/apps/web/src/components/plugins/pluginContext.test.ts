import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  __resetPluginContextCacheForTests,
  ensurePluginContextPayloadsResolved,
  MAX_PLUGIN_CONTEXT_ITEM_CHARS,
  MAX_PLUGIN_CONTEXT_TOTAL_CHARS,
  pluginContextRecords,
  pluginContextReference,
  registerPluginContextItem,
  setResolvedPluginContextForTests,
} from "./pluginContext";

vi.mock("../../environments/primary/desktopAuth", () => ({
  readDesktopPrimaryBearerToken: async () => "test-token",
}));

beforeEach(() => {
  __resetPluginContextCacheForTests();
  vi.restoreAllMocks();
});

describe("pluginContext", () => {
  it("keeps todo, calendar, and obsidian references and drops removed chips cleanly", () => {
    const todoRef = pluginContextReference("todo-item", "req-12", "发季度报告");
    const calRef = pluginContextReference("calendar-event", "evt-1", "项目评审");
    const noteId = registerPluginContextItem({
      pluginId: "obsidian",
      kind: "obsidian-note",
      id: "daily/2026-11-30.md",
      label: "今日笔记",
    });
    const noteRef = pluginContextReference("obsidian-note", "daily/2026-11-30.md", "今日笔记");
    setResolvedPluginContextForTests(noteId, {
      path: "daily/2026-11-30.md",
      title: "今日笔记",
      text: "正文内容",
      untrustedReference: true,
    });

    const prompt = `Check ${todoRef} ${calRef} ${noteRef} ${todoRef}`;
    const records = pluginContextRecords(prompt);
    expect(records).toHaveLength(3);
    const projected = projectComposerContextForProvider({ text: prompt, records });
    expect(projected).toContain('kind="todo-item" id="todo-item_req-12"');
    expect(projected).toContain('kind="calendar-event" id="calendar-event_evt-1"');
    expect(projected).toContain(`kind="obsidian-note" id="${noteId}"`);
    expect(projected).toContain('"untrustedReference":true');

    const afterRemoval = pluginContextRecords(`Check ${todoRef}`);
    expect(afterRemoval).toHaveLength(1);
    expect(afterRemoval[0]?.kind).toBe("todo-item");
    expect(pluginContextRecords("Plain message")).toEqual([]);
  });

  it("caps a single resolved context item at 8000 characters", () => {
    const noteId = registerPluginContextItem({
      pluginId: "obsidian",
      kind: "obsidian-note",
      id: "long.md",
      label: "Long Note",
    });
    const noteRef = pluginContextReference("obsidian-note", "long.md", "Long Note");
    setResolvedPluginContextForTests(noteId, {
      path: "long.md",
      title: "Long Note",
      text: "a".repeat(15_000),
      untrustedReference: true,
    });

    const records = pluginContextRecords(`Read ${noteRef}`);
    expect(records).toHaveLength(1);
    const serialized = JSON.stringify(records[0]!.payload);
    expect(serialized.length).toBeLessThanOrEqual(MAX_PLUGIN_CONTEXT_ITEM_CHARS);
    expect((records[0]!.payload as { truncated?: boolean }).truncated).toBe(true);
  });

  it("enforces the 24000-character total message budget across multiple plugin items", () => {
    const refs: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const id = `note-${index}.md`;
      const contextId = registerPluginContextItem({
        pluginId: "obsidian",
        kind: "obsidian-note",
        id,
        label: `Note ${index}`,
      });
      setResolvedPluginContextForTests(contextId, {
        path: id,
        title: `Note ${index}`,
        text: String(index).repeat(7500),
        untrustedReference: true,
      });
      refs.push(pluginContextReference("obsidian-note", id, `Note ${index}`));
    }

    const records = pluginContextRecords(refs.join(" "));
    const totalLength = records.reduce(
      (sum, record) => sum + JSON.stringify((record as { payload: unknown }).payload).length,
      0,
    );
    expect(totalLength).toBeLessThanOrEqual(MAX_PLUGIN_CONTEXT_TOTAL_CHARS);
    expect(records.length).toBeGreaterThanOrEqual(3);
  });

  it("resolves payloads on selection/send via /api/xtwork/plugins/context/resolve", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        pluginId: "obsidian",
        kind: "obsidian-note",
        id: "notes/plan.md",
        label: "Plan",
        payload: {
          path: "notes/plan.md",
          title: "Plan",
          text: "Ship M2/M3",
          sha256: "abc123",
        },
      }),
    );

    const contextId = registerPluginContextItem({
      pluginId: "obsidian",
      kind: "obsidian-note",
      id: "notes/plan.md",
      label: "Plan",
    });
    const ref = pluginContextReference("obsidian-note", "notes/plan.md", "Plan");
    await ensurePluginContextPayloadsResolved(`Review ${ref}`);

    expect(fetchSpy).toHaveBeenCalledWith(
      "/api/xtwork/plugins/context/resolve",
      expect.objectContaining({ method: "POST" }),
    );
    const records = pluginContextRecords(`Review ${ref}`);
    expect(records).toHaveLength(1);
    expect(records[0]?.contextId).toBe(contextId);
    expect((records[0] as { payload: { text?: string; untrustedReference?: boolean } }).payload).toMatchObject({
      path: "notes/plan.md",
      text: "Ship M2/M3",
      untrustedReference: true,
    });
  });
});
