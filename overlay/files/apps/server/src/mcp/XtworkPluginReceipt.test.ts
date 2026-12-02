import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { readPluginActionReceipt } from "../../../../packages/shared/src/xtworkPluginReceipt.ts";
import { isTodoId, readTodoCreateReceipt } from "../../../../packages/shared/src/xtworkTodoReceipt.ts";

const makeDynamicToolItem = (
  toolName: string,
  structuredContent: unknown,
  status: "completed" | "in_progress" | "failed" = "completed",
) =>
  ({
    type: "dynamic_tool",
    id: "item-1",
    turnId: "turn-1",
    toolName,
    status,
    input: {},
    output: structuredContent === undefined ? {} : { structuredContent },
  }) as unknown as OrchestrationV2TurnItem;

describe("xtworkPluginReceipt", () => {
  it("parses todo__create receipts and keeps xtworkTodoReceipt backward compatible", () => {
    const item = makeDynamicToolItem("mcp__t3-code__todo__create", {
      id: "req-abc123",
      title: "Buy milk",
      createdAt: "2026-11-30T10:00:00.000Z",
      due: "2026-12-01",
      reminderAt: "2026-12-01T09:00:00+08:00",
    });

    expect(readPluginActionReceipt(item)).toEqual({
      kind: "todo__create",
      id: "req-abc123",
      title: "Buy milk",
      createdAt: "2026-11-30T10:00:00.000Z",
      due: "2026-12-01",
      reminderAt: "2026-12-01T09:00:00+08:00",
    });
    expect(readTodoCreateReceipt(item)).toEqual({
      id: "req-abc123",
      title: "Buy milk",
      createdAt: "2026-11-30T10:00:00.000Z",
    });
    expect(isTodoId("req-abc123")).toBe(true);
    expect(isTodoId("INVALID")).toBe(false);
  });

  it("parses calendar__create receipts", () => {
    const item = makeDynamicToolItem("mcp__t3-code__calendar__create", {
      id: "req-cal-1",
      title: "Design sync",
      allDay: false,
      startDate: "2026-12-01",
      startAt: "2026-12-01T15:00:00+08:00",
      endAt: "2026-12-01T15:30:00+08:00",
      timeZone: "Asia/Shanghai",
      location: "Room A",
      defaultDurationApplied: true,
      createdAt: "2026-11-30T10:00:00.000Z",
    });

    expect(readPluginActionReceipt(item)).toEqual({
      kind: "calendar__create",
      id: "req-cal-1",
      title: "Design sync",
      allDay: false,
      startDate: "2026-12-01",
      startAt: "2026-12-01T15:00:00+08:00",
      endAt: "2026-12-01T15:30:00+08:00",
      timeZone: "Asia/Shanghai",
      location: "Room A",
      defaultDurationApplied: true,
      createdAt: "2026-11-30T10:00:00.000Z",
    });
    expect(readTodoCreateReceipt(item)).toBeNull();
  });

  it("parses obsidian__write success and conflict receipts", () => {
    const writtenItem = makeDynamicToolItem("mcp__t3-code__obsidian__write", {
      written: true,
      conflict: false,
      path: "notes/review.md",
      sha256: "abc123",
    });
    expect(readPluginActionReceipt(writtenItem)).toEqual({
      kind: "obsidian__write",
      written: true,
      conflict: false,
      path: "notes/review.md",
      sha256: "abc123",
    });

    const conflictItem = makeDynamicToolItem("mcp__t3-code__obsidian__write", {
      written: false,
      conflict: true,
      path: "notes/review.md",
      currentSha256: "def456",
    });
    expect(readPluginActionReceipt(conflictItem)).toEqual({
      kind: "obsidian__write",
      written: false,
      conflict: true,
      path: "notes/review.md",
      currentSha256: "def456",
    });
  });

  it("parses app__prepare_feedback receipts with and without threadId", () => {
    const withThread = makeDynamicToolItem("mcp__t3-code__app__prepare_feedback", {
      draftId: "draft-abc_123",
      category: "bug",
      title: "Provider auth hangs on retry",
      bodyPreview: "Reproduced after switching workspaces",
      threadId: "thread-42",
      attachSession: true,
      createdAt: "2026-12-02T10:00:00.000Z",
    });

    expect(readPluginActionReceipt(withThread)).toEqual({
      kind: "app__prepare_feedback",
      draftId: "draft-abc_123",
      category: "bug",
      title: "Provider auth hangs on retry",
      bodyPreview: "Reproduced after switching workspaces",
      threadId: "thread-42",
      attachSession: true,
      createdAt: "2026-12-02T10:00:00.000Z",
    });

    const withoutThread = makeDynamicToolItem("mcp__t3-code__app__prepare_feedback", {
      draftId: "draft_minimal_1",
      category: "feature",
      title: "Export board as markdown",
      bodyPreview: "",
      attachSession: false,
      createdAt: "2026-12-02T10:05:00.000Z",
    });

    expect(readPluginActionReceipt(withoutThread)).toEqual({
      kind: "app__prepare_feedback",
      draftId: "draft_minimal_1",
      category: "feature",
      title: "Export board as markdown",
      bodyPreview: "",
      attachSession: false,
      createdAt: "2026-12-02T10:05:00.000Z",
    });
  });

  it("rejects undone, incomplete, or malformed receipts", () => {
    expect(
      readPluginActionReceipt(
        makeDynamicToolItem("mcp__t3-code__todo__create", {
          id: "req-1",
          title: "X",
          createdAt: "2026-11-30T10:00:00.000Z",
          undone: true,
        }),
      ),
    ).toBeNull();
    expect(
      readPluginActionReceipt(
        makeDynamicToolItem(
          "mcp__t3-code__calendar__create",
          {
            id: "req-cal-1",
            title: "Design sync",
            allDay: false,
            startDate: "2026-12-01",
            startAt: "2026-12-01T15:00:00+08:00",
            endAt: "2026-12-01T15:30:00+08:00",
            timeZone: "Asia/Shanghai",
            createdAt: "2026-11-30T10:00:00.000Z",
          },
          "in_progress",
        ),
      ),
    ).toBeNull();
    expect(
      readPluginActionReceipt(
        makeDynamicToolItem("mcp__t3-code__obsidian__write", {
          written: true,
          path: "notes/review.md",
        }),
      ),
    ).toBeNull();
    expect(
      readPluginActionReceipt(
        makeDynamicToolItem("mcp__t3-code__app__prepare_feedback", {
          draftId: "INVALID-UPPERCASE",
          category: "bug",
          title: "Crash",
          bodyPreview: "details",
          attachSession: true,
          createdAt: "2026-12-02T10:00:00.000Z",
        }),
      ),
    ).toBeNull();
    expect(
      readPluginActionReceipt(
        makeDynamicToolItem("mcp__t3-code__app__prepare_feedback", {
          draftId: "draft-1",
          category: "invalid_category",
          title: "Crash",
          bodyPreview: "details",
          attachSession: true,
          createdAt: "2026-12-02T10:00:00.000Z",
        }),
      ),
    ).toBeNull();
    expect(
      readPluginActionReceipt(
        makeDynamicToolItem("mcp__t3-code__app__prepare_feedback", {
          draftId: "draft-1",
          category: "improvement",
          title: "   ",
          bodyPreview: "details",
          attachSession: false,
          createdAt: "2026-12-02T10:00:00.000Z",
        }),
      ),
    ).toBeNull();
    expect(
      readPluginActionReceipt(
        makeDynamicToolItem("mcp__t3-code__app__prepare_feedback", {
          draftId: "draft-1",
          category: "improvement",
          title: "Speed up boot",
          bodyPreview: "details",
          attachSession: "yes",
          createdAt: "2026-12-02T10:00:00.000Z",
        }),
      ),
    ).toBeNull();
    expect(
      readPluginActionReceipt(
        makeDynamicToolItem("mcp__t3-code__app__prepare_feedback", {
          draftId: "draft-1",
          category: "bug",
          title: "Speed up boot",
          bodyPreview: "details",
          threadId: 123,
          attachSession: true,
          createdAt: "2026-12-02T10:00:00.000Z",
        }),
      ),
    ).toBeNull();
    expect(
      readPluginActionReceipt(
        makeDynamicToolItem(
          "mcp__t3-code__app__prepare_feedback",
          {
            draftId: "draft-1",
            category: "bug",
            title: "Speed up boot",
            bodyPreview: "details",
            attachSession: true,
            createdAt: "2026-12-02T10:00:00.000Z",
          },
          "failed",
        ),
      ),
    ).toBeNull();
  });
});
