import { describe, expect, it } from "vite-plus/test";
import {
  getLeadingFrontmatter,
  serializeFlatLeadingFrontmatter,
  splitFrontmatterAndBody,
} from "./vaultFrontmatter";
import {
  createVaultImageMarkup,
  encodeVaultImageDragPayload,
  isVaultImageDragPath,
} from "./vaultImageDrag";
import { markdownBodyToTiptapHtml, tiptapJsonToMarkdown } from "./vaultMarkdownCodec";
import {
  buildVaultTree,
  displayVaultFileLabel,
  getVaultFolderAncestors,
  getVaultRelativeMediaPath,
  hasSameVaultTreeEntries,
} from "./vaultTreeModel";
import { resolveVaultWikiLink } from "./vaultWikilinks";

describe("vaultTreeModel", () => {
  it("builds nested folder trees, computes labels, ancestors, and relative media paths", () => {
    expect(displayVaultFileLabel("architecture.md", "markdown")).toBe("architecture");
    expect(displayVaultFileLabel("cover.png", "image")).toBe("cover");
    expect(getVaultFolderAncestors("a/b/c.md")).toEqual(["a", "a/b"]);
    expect(getVaultRelativeMediaPath("docs/guides/intro.md", "docs/assets/pic.png")).toBe(
      "../assets/pic.png",
    );
    expect(getVaultRelativeMediaPath("root.md", "assets/pic.png")).toBe("assets/pic.png");

    const entries = [
      { kind: "folder" as const, relativePath: "projects", name: "projects" },
      {
        kind: "file" as const,
        relativePath: "projects/spec.md",
        name: "spec.md",
        fileKind: "markdown" as const,
        size: 120,
        modifiedAt: 1,
      },
      {
        kind: "file" as const,
        relativePath: "cover.png",
        name: "cover.png",
        fileKind: "image" as const,
        size: 512,
        modifiedAt: 2,
      },
    ];
    const tree = buildVaultTree(entries);
    expect(tree.files.map((f) => f.relativePath)).toEqual(["cover.png"]);
    expect(tree.folders.get("projects")?.files.map((f) => f.relativePath)).toEqual([
      "projects/spec.md",
    ]);
    expect(hasSameVaultTreeEntries(entries, [...entries])).toBe(true);
  });
});

describe("vaultWikilinks", () => {
  it("resolves exact root, current folder, and unique suffix while ignoring images and anchors", () => {
    const files = [
      "Home.md",
      "projects/Spec.md",
      "projects/Notes.md",
      "archive/Notes.md",
      "projects/diagram.png",
    ];
    expect(resolveVaultWikiLink("Home", "projects/Spec.md", files)).toBe("Home.md");
    expect(resolveVaultWikiLink("Notes", "projects/Spec.md", files)).toBe("projects/Notes.md");
    expect(resolveVaultWikiLink("Spec", "Home.md", files)).toBe("projects/Spec.md");
    expect(resolveVaultWikiLink("Notes", "Home.md", files)).toBeNull();
    expect(resolveVaultWikiLink("diagram.png", "Home.md", files)).toBeNull();
    expect(resolveVaultWikiLink("Home#section", "projects/Spec.md", files)).toBeNull();
  });
});

describe("vaultImageDrag", () => {
  it("validates relative image drag paths and formats relative markdown image markup", () => {
    expect(isVaultImageDragPath("assets/a.png")).toBe(true);
    expect(isVaultImageDragPath("../escape.png")).toBe(false);
    expect(isVaultImageDragPath("/abs/a.png")).toBe(false);
    expect(isVaultImageDragPath(".hidden/a.png")).toBe(false);
    expect(isVaultImageDragPath("notes/doc.md")).toBe(false);
    expect(encodeVaultImageDragPayload("assets/a.png")).toBe('{"relativePath":"assets/a.png"}');
    expect(createVaultImageMarkup("docs/note.md", "assets/my [pic].png")).toBe(
      "![my \\[pic\\]](<../assets/my [pic].png>)",
    );
  });
});

describe("vaultFrontmatter & vaultMarkdownCodec", () => {
  it("edits flat frontmatter safely while rejecting nested YAML and round-trips core Markdown", () => {
    const doc = "---\ntitle: Spec\nstatus: draft\n---\n\n# Heading\n\nSee [[Target|Alias]]";
    const split = splitFrontmatterAndBody(doc);
    expect(split.properties).toEqual([
      { key: "title", value: "Spec" },
      { key: "status", value: "draft" },
    ]);
    const updated = serializeFlatLeadingFrontmatter(doc, [
      { key: "title", value: "Spec" },
      { key: "status", value: "done" },
    ]);
    expect(updated).toContain("status: done");

    const nested = "---\ntags:\n  - a\n---\nBody";
    expect(getLeadingFrontmatter(nested.split("\n"))).toBeNull();

    const html = markdownBodyToTiptapHtml("# Title\n\n- [x] Done\n\nSee [[Spec|设计稿]]");
    expect(html).toContain("<h1>Title</h1>");
    expect(html).toContain('data-checked="true"');
    expect(html).toContain('data-vault-wikilink="Spec"');

    const roundTripped = tiptapJsonToMarkdown({
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Plan" }] },
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Open " },
            { type: "vaultWikiLink", attrs: { target: "Spec", label: "设计稿" } },
          ],
        },
      ],
    });
    expect(roundTripped).toBe("## Plan\n\nOpen [[Spec|设计稿]]");

    const dollarHtml = markdownBodyToTiptapHtml("Code `$& $$ $'` and nested:\n\n- parent\n  - child");
    expect(dollarHtml).toContain("<code>$&amp; $$ $'</code>");
    expect(dollarHtml).toContain("<ul><li><p>parent</p><ul><li><p>child</p></li></ul></li></ul>");
  });
});
