import "~/index.css";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { VaultView } from "./VaultView";

vi.mock("../../environments/primary/desktopAuth", () => ({
  readDesktopPrimaryBearerToken: async () => "test-token",
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("VaultView", () => {
  it("supports default Vault setup, allowAgentWrites toggle, note viewing, wikilink navigation, and omits Pandoc export", async () => {
    let summary: Record<string, unknown> | null = null;
    const notes: Record<string, { content: string; sha256: string }> = {
      "Inbox/Welcome.md": {
        content: "---\nstatus: draft\n---\n\n# Welcome\n\nOpen [[Roadmap|路线图]]",
        sha256: "sha-welcome",
      },
      "Roadmap.md": {
        content: "# Roadmap\n\nShip v2 cleanly.",
        sha256: "sha-roadmap",
      },
    };
    const entries = [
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
    ];
    let lastAllowWrites = false;
    let configGetCount = 0;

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
          return jsonResp({ entries });
        }
        if (url.startsWith("/api/xtwork/vault/file?path=")) {
          const path = decodeURIComponent(url.split("path=")[1] ?? "");
          const note = notes[path];
          return jsonResp({
            relativePath: path,
            content: note?.content ?? "",
            sha256: note?.sha256 ?? "sha",
            modifiedAt: Date.now(),
          });
        }
        if (url === "/api/xtwork/vault/focus") {
          return jsonResp({ context: null });
        }
        return jsonResp({});
      }),
    );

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
      expect(lastAllowWrites).toBe(true);
    });

    await screen.getByRole("button", { name: "Inbox" }).click();
    await screen.getByRole("button", { name: "Welcome" }).click();
    await expect.element(screen.getByTestId("vault-properties-bar")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "[路线图]" })).toBeVisible();

    await screen.getByRole("button", { name: "[路线图]" }).click();
    await expect.element(screen.getByText("Ship v2 cleanly.")).toBeVisible();

    const configCountBeforeEdit = configGetCount;
    await screen.getByRole("button", { name: "Markdown 源码" }).click();
    const sourceEditor = screen.getByTestId("vault-source-editor");
    await expect.element(sourceEditor).toBeVisible();
    await sourceEditor.fill("# Roadmap\n\nShip v2 cleanly and stay mounted.");
    await expect.element(sourceEditor).toBeVisible();
    expect(configGetCount).toBe(configCountBeforeEdit);
  });
});
