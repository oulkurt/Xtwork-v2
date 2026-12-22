import "~/index.css";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
} from "@tanstack/react-router";
import { page } from "vite-plus/test/browser";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { isDesktopSettingsPathVisible } from "../../desktopFeatureVisibility";
import { SETTINGS_DEVICE_ONLY_PATHS } from "./SettingsScopeSentence";
import { XtworkPrivacyContent } from "./XtworkPrivacyPanel";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("renders offline without network requests, avoids wiping app data to clear drafts, and fits 320px width with expanded paths", async () => {
  const fetchSpy = vi.fn(() => {
    throw new Error("Offline privacy disclosure must not call fetch");
  });
  vi.stubGlobal("fetch", fetchSpy);
  await page.viewport(320, 720);

  const screen = await render(<XtworkPrivacyContent localeOverride="zh" enableRouterLinks={false} />);

  await expect.element(screen.getByTestId("privacy-offline-badge")).toBeVisible();
  await expect.element(screen.getByRole("heading", { name: "数据与隐私" })).toBeVisible();
  await expect.element(screen.getByText("保存在本机的内容")).toBeVisible();
  await expect.element(screen.getByText("什么时候会发出去")).toBeVisible();
  await expect.element(screen.getByText("旧版记录导入与续聊")).toBeVisible();
  await expect.element(screen.getByText("如何控制与删除")).toBeVisible();
  await expect.element(screen.getByText(/不同启动之间保留草稿/)).toBeVisible();
  await expect.element(screen.getByText(/无需清理整个应用数据/)).toBeVisible();
  await expect.element(screen.getByText(/后台自动刷新/)).toBeVisible();

  await screen.getByRole("button", { name: "查看本机存储路径、服务地址与彻底清理方式" }).click();
  await expect.element(screen.getByText(/feedback-profile\.json/)).toBeVisible();
  await expect.element(screen.getByText(/https:\/\/llm-api\.sci-it\.com/)).toBeVisible();

  await screen.getByRole("button", { name: "查看说明范围与限制" }).click();
  await expect.element(screen.getByText(/无法保证覆盖所有自定义敏感文本/)).toBeVisible();

  const readmeLink = screen.getByRole("link", { name: /打开 README/ });
  await expect.element(readmeLink).toHaveAttribute(
    "href",
    "https://github.com/oulkurt/Xtwork-v2#数据与隐私",
  );

  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(320);
  expect(fetchSpy).not.toHaveBeenCalled();
});

it("navigates via real router links and marks /settings/privacy visible and device-only", async () => {
  expect(SETTINGS_DEVICE_ONLY_PATHS.has("/settings/privacy")).toBe(true);
  for (const path of [
    "/settings/privacy",
    "/settings/about",
    "/settings/general",
    "/settings/channels",
    "/settings/voice",
    "/settings/feedback",
    "/settings/maintenance",
  ]) {
    expect(isDesktopSettingsPathVisible(path, false)).toBe(true);
  }

  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const privacyRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/privacy",
    component: () => <XtworkPrivacyContent localeOverride="zh" enableRouterLinks />,
  });
  const aboutRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/about",
    component: () => <div data-testid="dest-about">About target</div>,
  });
  const generalRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/general",
    component: () => <div data-testid="dest-general">General target</div>,
  });
  const channelsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/channels",
    component: () => <div data-testid="dest-channels">Channels target</div>,
  });
  const voiceRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/voice",
    component: () => <div data-testid="dest-voice">Voice target</div>,
  });
  const feedbackRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/feedback",
    component: () => <div data-testid="dest-feedback">Feedback target</div>,
  });
  const maintenanceRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/maintenance",
    component: () => <div data-testid="dest-maintenance">Maintenance target</div>,
  });
  const routeTree = rootRoute.addChildren([
    privacyRoute,
    aboutRoute,
    generalRoute,
    channelsRoute,
    voiceRoute,
    feedbackRoute,
    maintenanceRoute,
  ]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/settings/privacy"] }),
  });

  await page.viewport(960, 720);
  const screen = await render(<RouterProvider router={router} />);
  await expect.element(screen.getByRole("heading", { name: "数据与隐私" })).toBeVisible();

  await screen.getByRole("link", { name: "前往旧版导入" }).click();
  await expect.element(screen.getByTestId("dest-general")).toBeVisible();
  expect(router.state.location.pathname).toBe("/settings/general");
  expect(router.state.location.hash).toBe("legacy-import");

  await router.navigate({ to: "/settings/privacy" });
  await screen.getByRole("link", { name: "返回关于" }).click();
  await expect.element(screen.getByTestId("dest-about")).toBeVisible();
  expect(router.state.location.pathname).toBe("/settings/about");
});

it("switches to English copy when locale is en", async () => {
  await page.viewport(960, 720);
  const screen = await render(<XtworkPrivacyContent localeOverride="en" enableRouterLinks={false} />);

  await expect.element(screen.getByRole("heading", { name: "Data & Privacy" })).toBeVisible();
  await expect.element(screen.getByText("What stays on your computer")).toBeVisible();
  await expect.element(screen.getByText("When data leaves this computer")).toBeVisible();
  await expect.element(screen.getByText("How to control and delete your data")).toBeVisible();
});
