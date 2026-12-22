import { describe, expect, it } from "vite-plus/test";
import { formatXtworkError } from "./xtworkErrorMessages";
import { getNextRovingIndex } from "./useRovingTabIndex";
import { formatMiddleTruncatePath } from "./formatMiddleTruncatePath";

describe("xtwork shared UI utilities", () => {
  it("translates raw HTTP and network errors into human-readable messages", () => {
    expect(formatXtworkError(new Error("请求失败 (HTTP 500)"))).toContain("服务暂时不可用");
    expect(formatXtworkError(new Error("HTTP 401"), { lang: "en" })).toContain("Permission");
    expect(
      formatXtworkError(new Error("Failed to fetch"), { draftPreserved: true }),
    ).toContain("本地编辑内容没有丢失");
    expect(formatXtworkError(new Error("标题不能为空"))).toBe("标题不能为空");
  });

  it("preserves root and trailing segments when middle-truncating long paths", () => {
    const formatted = formatMiddleTruncatePath(
      "/Users/mizu/Documents/Workspaces/Obsidian/ProductSpecs",
      36,
    );
    expect(formatted).toContain("ProductSpecs");
    expect(formatted).toContain("…");
    expect(formatted.length).toBeLessThanOrEqual(36);
    expect(formatMiddleTruncatePath("~/Notes/Today", 36)).toBe("~/Notes/Today");
  });

  it("computes wrapping roving tabindex indices for horizontal and vertical navigation", () => {
    expect(getNextRovingIndex(0, 3, "ArrowLeft", "horizontal")).toBe(2);
    expect(getNextRovingIndex(2, 3, "ArrowRight", "horizontal")).toBe(0);
    expect(getNextRovingIndex(1, 3, "Home", "horizontal")).toBe(0);
    expect(getNextRovingIndex(1, 3, "End", "horizontal")).toBe(2);
    expect(getNextRovingIndex(0, 3, "ArrowDown", "vertical")).toBe(1);
    expect(getNextRovingIndex(0, 2, "ArrowDown", "both")).toBe(1);
    expect(getNextRovingIndex(1, 2, "ArrowUp", "both")).toBe(0);
    expect(getNextRovingIndex(0, 2, "ArrowRight", "both")).toBe(1);
    expect(getNextRovingIndex(0, 2, "ArrowLeft", "both")).toBe(1);
    expect(getNextRovingIndex(0, 3, "Enter", "horizontal")).toBeNull();
  });
});
