import "~/index.css";
import { EnvironmentId } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { PluginApprovalBanner } from "./PluginApprovalBanner";

vi.mock("../../environments/primary/desktopAuth", () => ({
  readDesktopPrimaryBearerToken: async () => "test-token",
}));

vi.mock("../../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../env")>()),
  isElectron: true,
}));

vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  usePrimaryEnvironmentId: () => EnvironmentId.make("local"),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("displays pending plugin approval cards and submits approval decisions", async () => {
  vi.stubGlobal("desktopBridge", { xtwork: true });
  const decisions: Array<{ id: string; approved: boolean }> = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("/api/xtwork/plugins/approvals/req-1/decide")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { approved: boolean };
        decisions.push({ id: "req-1", approved: body.approved });
        return Response.json({ decided: true });
      }
      if (url.startsWith("/api/xtwork/plugins/approvals")) {
        return Response.json({
          approvals: [
            {
              id: "req-1",
              threadId: "thread-1",
              pluginId: "obsidian",
              toolName: "obsidian__write",
              inputSummary: '{"path":"notes/spec.md"}',
              input: { path: "notes/spec.md", content: "# Hello" },
              createdAt: "2026-11-30T09:00:00.000Z",
            },
          ],
        });
      }
      if (url === "/api/xtwork/plugins/events") {
        return new Response(new ReadableStream({ start() {} }), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      return Response.json({});
    }),
  );

  await using screen = await render(
    <PluginApprovalBanner environmentId={EnvironmentId.make("local")} threadId="thread-1" />,
  );

  await expect.element(screen.getByText("Obsidian 笔记请求写入文件")).toBeVisible();
  await expect.element(screen.getByText("notes/spec.md")).toBeVisible();
  await expect.element(screen.getByText("# Hello")).toBeVisible();
  await expect.element(screen.getByText("查看原始参数")).toBeVisible();

  await screen.getByRole("button", { name: "批准" }).click();
  await vi.waitFor(() => {
    expect(decisions).toEqual([{ id: "req-1", approved: true }]);
  });
  await expect.element(screen.getByText("Obsidian 笔记请求写入文件")).not.toBeInTheDocument();
});
