import { describe, expect, it } from "vite-plus/test";
import { VaultDocumentController } from "./vaultDocumentController";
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
import {
  findInlineVaultPreviews,
  findVaultDocumentMatches,
  getDisplayMathClosingDelimiter,
  shouldRebuildSyntaxDecorations,
} from "./vaultLiveLifecycle";
import {
  addVaultTableColumn,
  addVaultTableRow,
  isVaultTableSeparator,
  parseVaultGfmTable,
  removeVaultTableColumn,
  removeVaultTableRow,
  serializeVaultGfmTable,
  updateVaultTableCell,
} from "./vaultTableModel";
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

describe("vaultFrontmatter", () => {
  it("edits flat frontmatter safely while preserving CRLF and rejecting nested YAML", () => {
    const doc = "---\r\ntitle: Spec\r\nstatus: draft\r\n---\r\n\r\n# Heading\r\n";
    const split = splitFrontmatterAndBody(doc);
    expect(split.properties).toEqual([
      { key: "title", value: "Spec" },
      { key: "status", value: "draft" },
    ]);
    const updated = serializeFlatLeadingFrontmatter(doc, [
      { key: "title", value: "Spec" },
      { key: "status", value: "done" },
    ]);
    expect(updated).toBe("---\r\ntitle: Spec\r\nstatus: done\r\n---\r\n\r\n# Heading\r\n");

    const nested = "---\ntags:\n  - a\n---\nBody";
    expect(getLeadingFrontmatter(nested.split("\n"))).toBeNull();
  });
});

describe("vaultLiveLifecycle", () => {
  it("rebuilds decorations on syntaxTree or composing changes and extracts inline previews safely", () => {
    expect(
      shouldRebuildSyntaxDecorations({
        documentChanged: false,
        selectionChanged: false,
        focusChanged: false,
        syntaxTreeChanged: true,
        modeChanged: false,
        composingChanged: false,
      }),
    ).toBe(true);
    expect(
      shouldRebuildSyntaxDecorations({
        documentChanged: false,
        selectionChanged: false,
        focusChanged: false,
        syntaxTreeChanged: false,
        modeChanged: false,
        composingChanged: false,
      }),
    ).toBe(false);

    expect(getDisplayMathClosingDelimiter("  $$  ")).toBe("$$");
    expect(getDisplayMathClosingDelimiter("\\[")).toBe("\\]");
    expect(getDisplayMathClosingDelimiter("$$x$$")).toBeNull();

    const line =
      "Inline `$ignored$` then $E=mc^2$ and \\(a+b\\) and ![alt](<pic.png>) and <https://example.com>";
    const previews = findInlineVaultPreviews(line);
    expect(previews.map((p) => p.kind)).toEqual(["math", "math", "image", "autolink"]);
    expect(previews[0]).toMatchObject({ kind: "math", content: "E=mc^2" });
    expect(previews[2]).toMatchObject({ kind: "image", src: "pic.png", alt: "alt" });
    expect(previews[3]).toMatchObject({ kind: "autolink", content: "https://example.com" });

    expect(findVaultDocumentMatches("Alpha alpha ALPHA", "alpha")).toHaveLength(3);
    expect(
      findVaultDocumentMatches("Alpha alpha ALPHA", "alpha", {
        caseSensitive: true,
        wholeWord: false,
        regex: false,
      }),
    ).toEqual([{ from: 6, to: 11 }]);
    expect(
      findVaultDocumentMatches("a1 b2", "[a-z]\\d", {
        caseSensitive: false,
        wholeWord: false,
        regex: true,
      }),
    ).toHaveLength(2);
    expect(
      findVaultDocumentMatches("abc", "[", {
        caseSensitive: false,
        wholeWord: false,
        regex: true,
      }),
    ).toEqual([]);
  });
});

describe("vaultTableModel", () => {
  it("parses, edits, and serializes GFM tables with alignments and escaped pipes", () => {
    expect(isVaultTableSeparator("| :--- | :---: | ---: |")).toBe(true);
    expect(isVaultTableSeparator("| a | b |")).toBe(false);

    const src = "| Name | Score |\n| :--- | ---: |\n| A \\| B | 99 |";
    const parsed = parseVaultGfmTable(src);
    expect(parsed).toEqual({
      headers: ["Name", "Score"],
      alignments: ["left", "right"],
      rows: [["A | B", "99"]],
    });

    const edited = updateVaultTableCell(parsed!, 0, 1, "100");
    const withRow = addVaultTableRow(edited);
    const withCol = addVaultTableColumn(withRow);
    const trimmed = removeVaultTableColumn(removeVaultTableRow(withCol, 1), 2);
    expect(serializeVaultGfmTable(trimmed, "\r\n")).toBe(
      "| Name | Score |\r\n| :--- | ---: |\r\n| A \\| B | 100 |",
    );
  });
});

describe("VaultDocumentController", () => {
  it("serializes mid-flight edits with updated SHA-256 and detects remote conflicts", async () => {
    const controller = new VaultDocumentController({
      relativePath: "Note.md",
      content: "v1",
      sha256: "sha-1",
      modifiedAt: 100,
    });

    const calls: Array<{ content: string; expectedSha256: string }> = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    controller.setDraft("v2");
    const flushPromise = controller.flush(async (req) => {
      calls.push({ content: req.content, expectedSha256: req.expectedSha256 });
      if (calls.length === 1) {
        await firstGate;
        return { ok: true, relativePath: req.relativePath, sha256: "sha-2", modifiedAt: 200 };
      }
      return { ok: true, relativePath: req.relativePath, sha256: "sha-3", modifiedAt: 300 };
    });

    controller.setDraft("v3");
    releaseFirst();
    const result = await flushPromise;

    expect(result.ok).toBe(true);
    expect(calls).toEqual([
      { content: "v2", expectedSha256: "sha-1" },
      { content: "v3", expectedSha256: "sha-2" },
    ]);
    expect(controller.getSnapshot().base.sha256).toBe("sha-3");
    expect(controller.isDirty()).toBe(false);

    expect(
      controller.observeRemote({
        relativePath: "Note.md",
        content: "v4-remote",
        sha256: "sha-4",
        modifiedAt: 400,
      }),
    ).toBe("adopted");
    expect(controller.getSnapshot().draft).toBe("v4-remote");

    controller.setDraft("v5-local");
    expect(
      controller.observeRemote({
        relativePath: "Note.md",
        content: "v5-remote",
        sha256: "sha-5",
        modifiedAt: 500,
      }),
    ).toBe("conflict");
    expect(controller.getSnapshot().conflict).toBe(true);

    controller.replaceWithRemote({
      relativePath: "Note.md",
      content: "v5-remote",
      sha256: "sha-5",
      modifiedAt: 500,
    });
    expect(controller.getSnapshot().conflict).toBe(false);
    expect(controller.getSnapshot().draft).toBe("v5-remote");
  });
});
