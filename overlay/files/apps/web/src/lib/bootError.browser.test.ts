import type { DesktopBridge, DesktopUpdateState } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { detectOutdatedWindowsWebView2, showBootError } from "./bootError";
import { installWebCompatPolyfills } from "./webCompatPolyfills";
import { registerAppearancePluginLayer } from "../themePalette";
import indexHtmlSource from "../../index.html?raw";

describe("showBootError", () => {
  const originalBridge = window.desktopBridge;

  afterEach(() => {
    document.body.replaceChildren();
    if (originalBridge === undefined) {
      delete (window as { desktopBridge?: DesktopBridge }).desktopBridge;
    } else {
      window.desktopBridge = originalBridge;
    }
  });

  it("renders xtwork download, issue, and bundled log recovery links without upstream T3 branding", async () => {
    const bootShell = document.createElement("div");
    bootShell.id = "boot-shell";
    document.body.append(bootShell);

    window.desktopBridge = {
      xtwork: true,
      getClientPlatform: () => "darwin",
      onUpdateState: () => () => {},
      getUpdateState: async () => ({ status: "idle" }) as unknown as DesktopUpdateState,
      cliCommand: {
        getState: async () => ({
          supported: true,
          installedPath: "/tmp/t3",
          onPath: true,
          launcherPath: "/tmp/t3",
        }),
      },
    } as unknown as DesktopBridge;

    showBootError(new Error("boom"));

    const command = bootShell.querySelector("#boot-error-command code");
    if (!command) throw new Error("Expected boot error command element");
    await expect
      .poll(() => command.textContent)
      .toBe('tail -n 200 "$HOME/Library/Application Support/Xtwork-v2/backend.log"');

    const links = Array.from(bootShell.querySelectorAll("a"));
    const downloadLink = links.find(
      (link) => link.getAttribute("href") === "https://xiaotongwork.skykale.cn/index.html",
    );
    expect(downloadLink?.textContent).toBe("Download and reinstall 小瞳 Work");

    const issueLink = bootShell.querySelector<HTMLAnchorElement>("#boot-error-report a");
    expect(issueLink).toBeTruthy();
    const issueUrl = new URL(issueLink!.href);
    expect(`${issueUrl.origin}${issueUrl.pathname}`).toBe(
      "https://github.com/oulkurt/Xtwork-v2-feedback/issues/new",
    );
    expect(issueUrl.searchParams.get("template")).toBeNull();
    expect(issueUrl.searchParams.get("area")).toBeNull();
    expect(issueUrl.searchParams.get("title")).toBe("小瞳 Work failed to start");

    const renderedText = bootShell.textContent ?? "";
    const hrefs = links.map((link) => link.getAttribute("href") ?? "").join(" ");
    expect(renderedText).not.toContain("T3 Code");
    expect(renderedText).not.toContain("npx t3 triage");
    expect(hrefs).not.toContain("t3.codes");
    expect(hrefs).not.toContain("pingdotgg/t3code");
    expect(hrefs).not.toContain("oulkurt/Xtwork-v2/");
  });

  it("uses desktopBridge.getBackendLogPath when provided by the desktop shell", async () => {
    const bootShell = document.createElement("div");
    bootShell.id = "boot-shell";
    document.body.append(bootShell);

    window.desktopBridge = {
      xtwork: true,
      getClientPlatform: () => "darwin",
      getBackendLogPath: () => "/tmp/xtwork-isolated-profile/backend.log",
      onUpdateState: () => () => {},
      getUpdateState: async () => ({ status: "idle" }) as unknown as DesktopUpdateState,
      cliCommand: {
        getState: async () => ({
          supported: false,
          installedPath: null,
          onPath: false,
          launcherPath: null,
        }),
      },
    } as unknown as DesktopBridge;

    showBootError(new Error("boom"));

    const command = bootShell.querySelector("#boot-error-command code");
    if (!command) throw new Error("Expected boot error command element");
    await expect
      .poll(() => command.textContent)
      .toBe("tail -n 200 /tmp/xtwork-isolated-profile/backend.log");
  });

  it("shows WebView2 hint only on desktop Windows < 110 and falls back to copyable URL on openExternal failure", async () => {
    const bootShell = document.createElement("div");
    bootShell.id = "boot-shell";
    document.body.append(bootShell);

    const uaSpy = vi
      .spyOn(navigator, "userAgent", "get")
      .mockReturnValue(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/103.0.5060.53 Safari/537.36 Edg/103.0.1264.37",
      );
    const platformSpy = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");

    try {
      expect(
        detectOutdatedWindowsWebView2({
          surface: "desktop",
          platform: "windows",
          userAgent: navigator.userAgent,
        }),
      ).toEqual({ majorVersion: 103, rawVersion: "103.0.1264.37" });
      expect(
        detectOutdatedWindowsWebView2({
          surface: "web",
          platform: "windows",
          userAgent: navigator.userAgent,
        }),
      ).toBeNull();
      expect(
        detectOutdatedWindowsWebView2({
          surface: "desktop",
          platform: "windows",
          userAgent:
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36 Edg/131.0.2903.70",
        }),
      ).toBeNull();

      delete (window as { desktopBridge?: DesktopBridge }).desktopBridge;
      showBootError(new Error("browser fail"));
      const browserHint = bootShell.querySelector("#boot-error-webview2-hint");
      expect(browserHint?.textContent).toContain("103");
      expect(browserHint?.querySelector("a")).toBeNull();

      const openExternal = vi.fn(() => {
        throw new Error("shell unavailable");
      });
      window.desktopBridge = {
        xtwork: true,
        getClientPlatform: () => "windows",
        openExternal,
        onUpdateState: () => () => {},
        getUpdateState: async () => ({ status: "idle" }) as unknown as DesktopUpdateState,
        cliCommand: {
          getState: async () => ({
            supported: false,
            installedPath: null,
            onPath: false,
            launcherPath: null,
          }),
        },
      } as unknown as DesktopBridge;

      showBootError(new TypeError("_.toSorted is not a function"));

      const styleMatch = /<style>([\s\S]*?)<\/style>/i.exec(indexHtmlSource);
      expect(styleMatch?.[1]).toBeTruthy();
      const inlineStyle = document.createElement("style");
      inlineStyle.textContent = styleMatch![1]!;
      document.head.append(inlineStyle);

      try {
        expect(bootShell.dataset.bootError).toBe("true");
        const fallback = bootShell.querySelector<HTMLElement>("#boot-error-open-fallback");
        expect(fallback).toBeTruthy();
        expect(fallback?.hidden).toBe(true);
        expect(getComputedStyle(fallback!).display).toBe("none");

        const wv2Hint = bootShell.querySelector("#boot-error-webview2-hint");
        const wv2Link = wv2Hint?.querySelector<HTMLAnchorElement>("a");
        expect(wv2Link?.getAttribute("href")).toBe("https://go.microsoft.com/fwlink/p/?LinkId=2124703");
        wv2Link?.click();
        await expect
          .poll(() => openExternal.mock.calls)
          .toEqual([["https://go.microsoft.com/fwlink/p/?LinkId=2124703"]]);

        await expect.poll(() => fallback?.hidden).toBe(false);
        expect(getComputedStyle(fallback!).display).toBe("grid");
        expect(fallback?.querySelector("code")?.textContent).toBe(
          "https://go.microsoft.com/fwlink/p/?LinkId=2124703",
        );
      } finally {
        inlineStyle.remove();
      }
    } finally {
      uaSpy.mockRestore();
      platformSpy.mockRestore();
    }
  });

  it("polyfills Element.prototype.checkVisibility in real DOM including display: contents and content-visibility", () => {
    const original = Object.getOwnPropertyDescriptor(Element.prototype, "checkVisibility");
    expect(Reflect.deleteProperty(Element.prototype, "checkVisibility")).toBe(true);
    try {
      installWebCompatPolyfills(globalThis);
      expect(typeof Element.prototype.checkVisibility).toBe("function");

      const detached = document.createElement("div");
      expect(detached.checkVisibility()).toBe(false);

      const container = document.createElement("div");
      const child = document.createElement("button");
      child.textContent = "ok";
      container.append(child);
      document.body.append(container);
      expect(child.checkVisibility({ visibilityProperty: true })).toBe(true);

      child.style.display = "contents";
      expect(child.checkVisibility()).toBe(false);
      child.style.display = "inline-block";

      child.style.visibility = "hidden";
      expect(child.checkVisibility({ visibilityProperty: true })).toBe(false);
      expect(child.checkVisibility()).toBe(true);

      child.style.visibility = "visible";
      container.style.display = "none";
      expect(child.checkVisibility({ visibilityProperty: true })).toBe(false);
    } finally {
      if (original) {
        Object.defineProperty(Element.prototype, "checkVisibility", original);
      }
    }
  });

  it("handles bare global addEventListener with polyfilled AbortSignal.any and converts oklch theme variables to hex when oklch is unsupported", () => {
    const origAny = Object.getOwnPropertyDescriptor(AbortSignal, "any");
    const origFetch = globalThis.fetch;
    const origRequest = globalThis.Request;
    const origResClone = Response.prototype.clone;
    const origResText = Response.prototype.text;
    const origGetReader = ReadableStream.prototype.getReader;
    const origAdd = EventTarget.prototype.addEventListener;
    const origRemove = EventTarget.prototype.removeEventListener;
    expect(Reflect.deleteProperty(AbortSignal, "any")).toBe(true);
    try {
      installWebCompatPolyfills(globalThis);
      const source = new AbortController();
      let bareFired = 0;
      const bareAdd = window.addEventListener;
      const bareRemove = window.removeEventListener;
      const onBare = () => {
        bareFired += 1;
      };
      expect(() =>
        bareAdd("xtwork-bare-event", onBare, { signal: AbortSignal.any([source.signal]) }),
      ).not.toThrow();
      window.dispatchEvent(new Event("xtwork-bare-event"));
      expect(bareFired).toBe(1);
      source.abort();
      window.dispatchEvent(new Event("xtwork-bare-event"));
      expect(bareFired).toBe(1);
      expect(() => bareRemove("xtwork-bare-event", onBare)).not.toThrow();
    } finally {
      if (origAny) {
        Object.defineProperty(AbortSignal, "any", origAny);
      }
      globalThis.fetch = origFetch;
      globalThis.Request = origRequest;
      Response.prototype.clone = origResClone;
      Response.prototype.text = origResText;
      ReadableStream.prototype.getReader = origGetReader;
      EventTarget.prototype.addEventListener = origAdd;
      EventTarget.prototype.removeEventListener = origRemove;
    }

    const cssSupportsSpy = vi.spyOn(CSS, "supports").mockImplementation((...args: unknown[]) => {
      if (args[0] === "color" && typeof args[1] === "string" && args[1].includes("oklch")) {
        return false;
      }
      return true;
    });
    const probeRoot = document.createElement("div");
    document.body.append(probeRoot);
    let unregister = () => {};
    try {
      unregister = registerAppearancePluginLayer(probeRoot, {
        canvas: "oklch(1 0 0)",
        surface: "oklch(0.98 0 0)",
      });
      expect(probeRoot.style.getPropertyValue("--app-theme-canvas")).toBe("#ffffff");
      expect(probeRoot.style.getPropertyValue("--app-theme-surface")).toMatch(/^#[0-9a-f]{6}$/);
      probeRoot.style.backgroundColor = "var(--app-theme-canvas)";
      expect(getComputedStyle(probeRoot).backgroundColor).toBe("rgb(255, 255, 255)");
    } finally {
      unregister();
      probeRoot.remove();
      cssSupportsSpy.mockRestore();
    }
  });
});
