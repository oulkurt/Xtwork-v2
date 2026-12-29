import "~/index.css";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { dispatchPluginViewsNotify } from "./pluginClient";
import { PluginViewFrame } from "./PluginViewFrame";

vi.mock(import("../../environments/primary/desktopAuth"), () => ({
  readDesktopPrimaryBearerToken: async () => "test-token",
}));

afterEach(() => {
  document.documentElement.classList.remove("dark");
  document.documentElement.removeAttribute("data-theme-id");
  document.documentElement.style.removeProperty("--primary");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("loads plugin view HTML with Bearer auth and bridges view-call, pickFolder, theme, and notify RPC", async () => {
  const folderCalls: Array<string> = [];
  const enableCalls: Array<{ enabled: boolean; approveCapabilities: boolean }> = [];
  const receivedByIframe: Array<unknown> = [];

  vi.stubGlobal("desktopBridge", {
    xtwork: true,
    pickFolder: vi.fn(async () => "/Users/test/Vault"),
  });

  window.addEventListener("message", (event) => {
    const payload = event.data as { readonly channel?: string; readonly payload?: unknown } | null;
    if (payload?.channel === "xtwork:test-ack") {
      receivedByIframe.push(payload.payload);
    }
  });

  const html = `<!doctype html><html><body>
    <button id="load-btn">Load</button>
    <button id="pick-btn">Pick</button>
    <div id="out"></div>
    <script>
      const out = document.querySelector("#out");
      window.addEventListener("message", (e) => {
        if (e.data?.channel !== "xtwork:plugin-view") return;
        parent.postMessage({ channel: "xtwork:test-ack", payload: e.data }, "*");
        if (e.data.error) {
          out.textContent = "error:" + e.data.error;
          return;
        }
        if (e.data.id === 1) out.textContent = "loaded:" + JSON.stringify(e.data.value);
        if (e.data.id === 2) out.textContent = "picked:" + JSON.stringify(e.data.value);
      });
      document.querySelector("#load-btn").addEventListener("click", () => {
        parent.postMessage({ channel: "xtwork:plugin-view", id: 1, type: "call", method: "status", input: {} }, "*");
      });
      document.querySelector("#pick-btn").addEventListener("click", () => {
        parent.postMessage({ channel: "xtwork:plugin-view", id: 2, type: "pickFolder" }, "*");
      });
    </script>
  </body></html>`;

  const baseFetch = window.fetch.bind(window);
  vi.spyOn(window, "fetch").mockImplementation(async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === "/api/xtwork/plugins/obsidian/view/obsidian") {
      return new Response(html, { status: 200, headers: { "Content-Type": "text/html" } });
    }
    if (url === "/api/xtwork/plugins/obsidian/view-call") {
      return Response.json({ connected: false });
    }
    if (url === "/api/xtwork/plugins/obsidian/folder") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { folderPath: string };
      folderCalls.push(body.folderPath);
      return Response.json({ plugin: { pluginId: "obsidian", enabled: false } });
    }
    if (url === "/api/xtwork/plugins/obsidian/enable") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        enabled: boolean;
        approveCapabilities: boolean;
      };
      enableCalls.push(body);
      return Response.json({ plugin: { pluginId: "obsidian", enabled: true } });
    }
    return baseFetch(input, init);
  });

  await using _screen = await render(
    <PluginViewFrame pluginId="obsidian" viewId="obsidian" title="Obsidian 笔记" />,
  );

  const frame = page.frameLocator(page.getByTitle("Obsidian 笔记"));
  await frame.getByRole("button", { name: "Load" }).click();
  await frame.getByText('loaded:{"connected":false}').click();

  await frame.getByRole("button", { name: "Pick" }).click();
  await vi.waitFor(() => {
    expect(folderCalls).toEqual(["/Users/test/Vault"]);
    expect(enableCalls).toEqual([{ enabled: true, approveCapabilities: false }]);
  });
  await frame.getByText('picked:{"cancelled":false,"path":"/Users/test/Vault"}').click();

  document.documentElement.style.setProperty("--primary", "#466fbd");
  document.documentElement.setAttribute("data-theme-id", "ocean");
  document.documentElement.classList.add("dark");
  dispatchPluginViewsNotify("obsidian");

  await vi.waitFor(() => {
    const themeMessage = receivedByIframe.find(
      (entry): entry is { readonly channel: string; readonly theme: string; readonly tokens?: { readonly primary?: string } } =>
        typeof entry === "object" &&
        entry !== null &&
        "theme" in entry &&
        (entry as { theme?: string }).theme === "dark",
    );
    expect(themeMessage).toMatchObject({
      channel: "xtwork:plugin-view",
      theme: "dark",
      tokens: expect.objectContaining({ primary: "#466fbd" }),
    });
    expect(receivedByIframe).toContainEqual({
      channel: "xtwork:plugin-view",
      type: "notify",
    });
  });
});

it("uses the iframe owner, a live grant and a user click for each native link confirmation", async () => {
  const open = vi.fn(async () => false);
  const replies: unknown[] = [];
  const capture = (event: MessageEvent) => {
    if (event.data?.channel === "xtwork:link-test") replies.push(event.data.reply);
  };
  window.addEventListener("message", capture);
  using _listener = { [Symbol.dispose]: () => window.removeEventListener("message", capture) };
  vi.stubGlobal("desktopBridge", { openPluginExternal: open });
  const login = "https://login.example.com/qr?state=one#wechat_redirect";
  const html = `<button id="good">Sign in</button><button id="bad">Wrong site</button><script>
    const send = (url) => parent.postMessage({ channel: "xtwork:plugin-view", type: "openExternal", pluginId: "victim", id: 7, url }, "*");
    good.onclick = () => send("${login}");
    bad.onclick = () => send("https://login.example.com.evil.org/");
    onmessage = ({data}) => {
      if (data.id === 7) parent.postMessage({ channel: "xtwork:link-test", reply: data.error ?? data.value }, "*");
    };
  </script>`;
  let granted = false;
  vi.spyOn(window, "fetch").mockImplementation(async (url) => {
    if (url === "/api/xtwork/plugins/auth/view/sign-in") return new Response(html);
    if (url !== "/api/xtwork/plugins") throw new Error("Unexpected request");
    return Response.json({ plugins: [{
      pluginId: "auth", views: [{ id: "sign-in" }], enabled: true,
      grantedCapabilities: granted ? ["openExternal"] : [],
      permissions: { externalOrigins: ["https://login.example.com"] },
    }] });
  });
  await using _screen = await render(
    <PluginViewFrame pluginId="auth" viewId="sign-in" title="企业登录" />,
  );
  const frame = page.frameLocator(page.getByTitle("企业登录"));
  await frame.getByText("Sign in").click();
  const denied = "未授权此插件打开该网址。";
  await vi.waitFor(() => expect(replies).toEqual([denied]));
  granted = true;
  await frame.getByText("Sign in").click();
  await vi.waitFor(() => expect(replies).toEqual([denied, { opened: false }]));
  await frame.getByText("Wrong site").click();
  await vi.waitFor(() => expect(replies).toEqual([denied, { opened: false }, denied]));
  vi.spyOn(navigator.userActivation, "isActive", "get").mockReturnValue(false);
  await frame.getByText("Sign in").click();
  await vi.waitFor(() =>
    expect(replies).toEqual([denied, { opened: false }, denied, "请在插件中点击链接以打开浏览器。"]),
  );
  expect(open.mock.calls).toEqual([["auth", "https://login.example.com", login]]);
});
