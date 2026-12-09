import "~/index.css";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { VaultView } from "./VaultView";

vi.mock("../../environments/primary/desktopAuth", () => ({
  readDesktopPrimaryBearerToken: async () => "test-token",
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

interface MockNoteRecord {
  content: string;
  sha256: string;
  modifiedAt: number;
}

function createVaultFetchMock(options: {
  configured: boolean;
  notes: Record<string, MockNoteRecord>;
  entries: Array<Record<string, unknown>>;
}) {
  let summary: Record<string, unknown> | null = options.configured
    ? {
        vaultId: "v-default",
        displayName: "小瞳 Work Vault",
        inboxPath: "小瞳 Work Inbox",
        allowAgentWrites: false,
        configuredAt: Date.now(),
      }
    : null;
  let lastAllowWrites = false;
  let configGetCount = 0;
  let writeSeq = 0;
  const writes: Array<{ relativePath: string; content: string; expectedSha256?: string }> = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const jsonResp = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { "content-type": "application/json" },
        });

      if (url === "/api/xtwork/vault/config" && method === "GET") {
        configGetCount += 1;
        return jsonResp({ summary, configured: summary !== null });
      }
      if (url === "/api/xtwork/vault/candidates") {
        return jsonResp({ candidates: [] });
      }
      if (url === "/api/xtwork/vault/select-default" && method === "POST") {
        summary = {
          vaultId: "v-default",
          displayName: "小瞳 Work Vault",
          inboxPath: "小瞳 Work Inbox",
          allowAgentWrites: false,
          configuredAt: Date.now(),
        };
        return jsonResp({ summary });
      }
      if (url === "/api/xtwork/vault/config" && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { allowAgentWrites?: boolean };
        lastAllowWrites = body.allowAgentWrites === true;
        summary = { ...summary!, allowAgentWrites: lastAllowWrites };
        return jsonResp({ summary });
      }
      if (url === "/api/xtwork/vault/files") {
        return jsonResp({ entries: options.entries });
      }
      if (url.startsWith("/api/xtwork/vault/file?path=")) {
        const path = decodeURIComponent(url.split("path=")[1] ?? "");
        const note = options.notes[path];
        return jsonResp({
          relativePath: path,
          content: note?.content ?? "",
          sha256: note?.sha256 ?? "sha-empty",
          modifiedAt: note?.modifiedAt ?? Date.now(),
        });
      }
      if (url === "/api/xtwork/vault/file" && method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          relativePath: string;
          content: string;
          expectedSha256?: string;
        };
        writeSeq += 1;
        const nextSha = `sha-write-${writeSeq}`;
        const modifiedAt = Date.now() + writeSeq;
        options.notes[body.relativePath] = {
          content: body.content,
          sha256: nextSha,
          modifiedAt,
        };
        writes.push(body);
        return jsonResp({
          ok: true,
          relativePath: body.relativePath,
          sha256: nextSha,
          modifiedAt,
        });
      }
      if (url === "/api/xtwork/vault/focus") {
        return jsonResp({ context: null });
      }
      return jsonResp({});
    }),
  );

  return {
    getLastAllowWrites: () => lastAllowWrites,
    getConfigGetCount: () => configGetCount,
    getWrites: () => writes,
  };
}

describe("VaultView", () => {
  it("supports setup, immediate frame-1 Live Preview on file switch, wikilinks, and source toggle", async () => {
    const mock = createVaultFetchMock({
      configured: false,
      notes: {
        "Inbox/Welcome.md": {
          content: "---\nstatus: draft\n---\n\n# Welcome\n\nOpen [[Roadmap|路线图]]",
          sha256: "sha-welcome",
          modifiedAt: 1,
        },
        "Roadmap.md": {
          content: "# Roadmap\n\nShip v2 cleanly.",
          sha256: "sha-roadmap",
          modifiedAt: 2,
        },
      },
      entries: [
        { kind: "folder", relativePath: "Inbox", name: "Inbox" },
        {
          kind: "file",
          relativePath: "Inbox/Welcome.md",
          name: "Welcome.md",
          fileKind: "markdown",
          size: 64,
          modifiedAt: 1,
        },
        {
          kind: "file",
          relativePath: "Roadmap.md",
          name: "Roadmap.md",
          fileKind: "markdown",
          size: 32,
          modifiedAt: 2,
        },
      ],
    });

    await using screen = await render(
      <div style={{ height: "720px", width: "1100px" }}>
        <VaultView />
      </div>,
    );

    await expect.element(screen.getByTestId("vault-setup-view")).toBeVisible();
    await screen.getByTestId("vault-select-default-btn").click();
    await expect.element(screen.getByTestId("vault-workspace")).toBeVisible();

    expect(document.body.textContent).not.toContain("Pandoc");
    expect(document.body.textContent).not.toContain("导出 Word");
    expect(document.body.textContent).not.toContain("导出 PDF");

    await screen.getByRole("switch", { name: "允许 Agent 写入 Vault" }).click();
    await vi.waitFor(() => {
      expect(mock.getLastAllowWrites()).toBe(true);
    });

    await screen.getByRole("button", { name: "Inbox" }).click();
    await screen.getByRole("button", { name: "Welcome" }).click();

    await expect.element(screen.getByTestId("vault-properties-bar")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "路线图" })).toBeVisible();

    const welcomeH1 = document.querySelector(".cm-vault-h1") as HTMLElement | null;
    expect(welcomeH1).not.toBeNull();
    expect(welcomeH1!.textContent).toBe("Welcome");
    expect(Number.parseFloat(getComputedStyle(welcomeH1!).fontSize)).toBeGreaterThanOrEqual(24);
    expect(Number.parseInt(getComputedStyle(welcomeH1!).fontWeight, 10)).toBeGreaterThanOrEqual(600);

    await screen.getByRole("button", { name: "路线图" }).click();
    await expect.element(screen.getByText("Ship v2 cleanly.")).toBeVisible();

    const roadmapH1 = document.querySelector(".cm-vault-h1") as HTMLElement | null;
    expect(roadmapH1).not.toBeNull();
    expect(roadmapH1!.textContent).toBe("Roadmap");

    const configCountBeforeEdit = mock.getConfigGetCount();
    await screen.getByTestId("vault-mode-source-btn").click();
    await vi.waitFor(() => {
      expect(document.querySelector('[data-vault-mode="source"]')).not.toBeNull();
      expect(screen.getByTestId("vault-live-editor-content").element().textContent).toContain(
        "# Roadmap",
      );
    });

    await screen.getByTestId("vault-mode-live-btn").click();
    await vi.waitFor(() => {
      expect(document.querySelector('[data-vault-mode="live"]')).not.toBeNull();
      expect(document.querySelector(".cm-vault-h1")?.textContent).toBe("Roadmap");
    });
    expect(mock.getConfigGetCount()).toBe(configCountBeforeEdit);
  });

  it("renders typed Markdown live with computed styles, reveals syntax on cursor return, and toggles task checkboxes", async () => {
    const notes: Record<string, MockNoteRecord> = {
      "LiveTyping.md": {
        content: "",
        sha256: "sha-live",
        modifiedAt: 1,
      },
    };
    const mock = createVaultFetchMock({
      configured: true,
      notes,
      entries: [
        {
          kind: "file",
          relativePath: "LiveTyping.md",
          name: "LiveTyping.md",
          fileKind: "markdown",
          size: 0,
          modifiedAt: 1,
        },
      ],
    });

    await using screen = await render(
      <div style={{ height: "720px", width: "1100px" }}>
        <VaultView />
      </div>,
    );

    await screen.getByRole("button", { name: "LiveTyping" }).click();
    const editor = screen.getByTestId("vault-live-editor-content");
    await expect.element(editor).toBeVisible();

    await editor.click();
    await userEvent.keyboard(
      "# 实时标题{Enter}- [[ ] 待办任务{Enter}{Enter}> 引用内容{Enter}{Enter}**加粗文本** 与 $2*x + 3*y$ 与 *_* {Enter}末尾行",
    );

    await vi.waitFor(() => {
      const h1 = document.querySelector(".cm-vault-h1") as HTMLElement | null;
      expect(h1).not.toBeNull();
      expect(h1!.textContent).toBe("实时标题");
      expect(Number.parseFloat(getComputedStyle(h1!).fontSize)).toBeGreaterThanOrEqual(24);

      const bq = document.querySelector(".cm-vault-blockquote") as HTMLElement | null;
      expect(bq).not.toBeNull();
      expect(Number.parseFloat(getComputedStyle(bq!).borderLeftWidth)).toBeGreaterThan(0);

      expect(document.querySelector(".cm-vault-inline-math .katex")).not.toBeNull();
      expect(document.querySelector(".cm-vault-hr")).toBeNull();
    });

    const modKey = navigator.platform.toLowerCase().includes("mac") ? "Meta" : "Control";
    await userEvent.keyboard(`{${modKey}>}e{/${modKey}}`);
    await vi.waitFor(() => {
      expect(document.querySelector('[data-vault-mode="source"]')).not.toBeNull();
    });
    await userEvent.keyboard(`{${modKey}>}e{/${modKey}}`);
    await vi.waitFor(() => {
      expect(document.querySelector('[data-vault-mode="live"]')).not.toBeNull();
    });

    const checkbox = screen.getByRole("checkbox", { name: "标记为已完成" });
    await expect.element(checkbox).toBeVisible();
    await checkbox.click();

    await vi.waitFor(
      () => {
        expect(notes["LiveTyping.md"]?.content).toContain("- [x] 待办任务");
      },
      { timeout: 2500 },
    );
    expect(mock.getWrites().length).toBeGreaterThan(0);

    const h1Line = document.querySelector(".cm-vault-h1") as HTMLElement;
    h1Line.click();
    await userEvent.click(h1Line);
    await vi.waitFor(() => {
      const activeH1 = document.querySelector(".cm-vault-h1") as HTMLElement | null;
      expect(activeH1?.textContent).toContain("# 实时标题");
    });
  });

  it("preserves CRLF, nested YAML, fenced code, and display math byte-for-byte while editing interactive GFM tables and during Chinese IME", async () => {
    const complexDoc = [
      "---",
      "tags:",
      "  - alpha",
      "  - beta",
      "---",
      "",
      "```ts",
      "# not a heading",
      "const link = '[[NotAWikiLink]]';",
      "```",
      "",
      "| 列一 | 列二 |",
      "| :--- | ---: |",
      "| 初始 | 42 |",
      "",
      "$$",
      "a^2 + b^2 = c^2",
      "$$",
      "",
      "**重要**",
    ].join("\r\n");

    const notes: Record<string, MockNoteRecord> = {
      "Complex.md": {
        content: complexDoc,
        sha256: "sha-complex",
        modifiedAt: 1,
      },
    };
    createVaultFetchMock({
      configured: true,
      notes,
      entries: [
        {
          kind: "file",
          relativePath: "Complex.md",
          name: "Complex.md",
          fileKind: "markdown",
          size: complexDoc.length,
          modifiedAt: 1,
        },
      ],
    });

    await using screen = await render(
      <div style={{ height: "720px", width: "1100px" }}>
        <VaultView />
      </div>,
    );

    await screen.getByRole("button", { name: "Complex" }).click();

    await expect.element(screen.getByTestId("vault-table-widget")).toBeVisible();
    expect(document.querySelector('[data-testid="vault-properties-bar"]')).toBeNull();
    expect(document.querySelector('[data-vault-wikilink="NotAWikiLink"]')).toBeNull();
    expect(document.querySelector('[data-vault-codeblock="ts"]')).not.toBeNull();
    expect(document.querySelector('[data-vault-math="display"] .katex')).not.toBeNull();

    const cellInput = screen.getByRole("textbox", { name: "表格 第 1 行 第 2 列" });
    await cellInput.click();
    await userEvent.keyboard("{ArrowRight}{ArrowRight}{Backspace}{Backspace}995");
    await expect.element(screen.getByTestId("vault-table-widget")).toBeVisible();

    await vi.waitFor(
      () => {
        expect(notes["Complex.md"]?.content).toContain("| 初始 | 995 |");
      },
      { timeout: 2500 },
    );

    const saved = notes["Complex.md"]!.content;
    expect(saved.replace(/\r\n/g, "")).not.toContain("\n");
    expect(saved).toContain("| 列一 | 列二 |\r\n| :--- | ---: |\r\n| 初始 | 995 |");
    expect(saved).toContain("---\r\ntags:\r\n  - alpha\r\n  - beta\r\n---\r\n");
    expect(saved).toContain("```ts\r\n# not a heading\r\nconst link = '[[NotAWikiLink]]';\r\n```");
    expect(saved).toContain("$$\r\na^2 + b^2 = c^2\r\n$$");

    const strongLine = Array.from(document.querySelectorAll(".cm-line")).find((el) =>
      el.textContent?.includes("重要"),
    ) as HTMLElement | undefined;
    expect(strongLine).toBeDefined();
    await userEvent.click(strongLine!);

    const contentDom = screen.getByTestId("vault-live-editor-content").element() as HTMLElement;
    contentDom.dispatchEvent(new CompositionEvent("compositionstart", { data: "" }));
    contentDom.dispatchEvent(new CompositionEvent("compositionupdate", { data: "nihao" }));
    await userEvent.keyboard("你好世界");
    contentDom.dispatchEvent(new CompositionEvent("compositionend", { data: "你好世界" }));

    await vi.waitFor(
      () => {
        expect(notes["Complex.md"]?.content).toContain("你好世界");
        expect(notes["Complex.md"]?.content).toContain("重要");
      },
      { timeout: 2500 },
    );
  });
});
