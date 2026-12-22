import { describe, expect, it } from "vite-plus/test";
import { findUnboundImageReferences } from "./chatViewSend";

describe("findUnboundImageReferences", () => {
  it("detects unbound t3-context image references left behind after restart", () => {
    const prompt = "请看这张截图 ![preview.png](t3-context://v1/image/image_missing-1)";
    const unbound = findUnboundImageReferences(prompt, new Set());
    expect(unbound).toHaveLength(1);
    expect(unbound[0]?.label).toBe("preview.png");
    expect(unbound[0]?.contextId).toBe("image_missing-1");
  });

  it("ignores normal Markdown images, plain text, local slash commands, and bound or preparing images", () => {
    expect(
      findUnboundImageReferences("![diagram](https://example.com/a.png) ![local](./preview.png)", new Set()),
    ).toEqual([]);
    expect(findUnboundImageReferences("plain text preview.png without context uri", new Set())).toEqual([]);
    expect(findUnboundImageReferences("/clear", new Set())).toEqual([]);
    expect(
      findUnboundImageReferences(
        "![ok.png](t3-context://v1/image/image_bound-1) ![prep.png](t3-context://v1/image/image_prep-2)",
        new Set(["bound-1", "prep-2"]),
      ),
    ).toEqual([]);
    expect(
      findUnboundImageReferences(
        "![ok.png](t3-context://v1/image/image_bound-1) ![broken.png](t3-context://v1/image/image_gone-3)",
        new Set(["bound-1"]),
      ).map((item) => item.label),
    ).toEqual(["broken.png"]);
  });
});
