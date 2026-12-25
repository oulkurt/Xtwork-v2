import "~/index.css";
import "./xtworkMotion.css";
import "./xtworkBrand.css";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import {
  XTWORK_BRAND_STICKER_LAST_LAUNCH_KEY,
  XTWORK_BRAND_STICKER_SESSION_KEY,
  XTWORK_BRAND_STICKER_STORAGE_KEY,
  __resetLaunchBrandStickerForTests,
  resolveLaunchBrandStickerId,
  setBrandStickerPreference,
} from "../../lib/brandStickerPreference";
import { TRAZO_CURATED_STICKERS } from "../../vendor/brand-assets/trazo.mjs";
import { XtworkBrandStickerRow } from "../settings/XtworkBrandStickerRow";
import { XtworkBrandWordmark } from "./XtworkBrandWordmark";

function clearBrandStickerStorage() {
  window.localStorage.removeItem(XTWORK_BRAND_STICKER_STORAGE_KEY);
  window.localStorage.removeItem(XTWORK_BRAND_STICKER_LAST_LAUNCH_KEY);
  window.sessionStorage.removeItem(XTWORK_BRAND_STICKER_SESSION_KEY);
  __resetLaunchBrandStickerForTests();
}

beforeEach(() => {
  clearBrandStickerStorage();
});

afterEach(() => {
  clearBrandStickerStorage();
  vi.restoreAllMocks();
});

it("renders XTWork! with Allo styling and switches across random, pinned, and classic modes", async () => {
  const initialLaunchId = resolveLaunchBrandStickerId(() => 0);

  await using screen = await render(
    <div className="p-6">
      <XtworkBrandWordmark size="sidebar" />
    </div>,
    { router: false },
  );

  const wordmark = screen.getByTestId("xtwork-brand-wordmark");
  await expect.element(wordmark).toBeVisible();
  expect(wordmark.element().getAttribute("data-brand-mode")).toBe("random");
  expect(wordmark.element().getAttribute("data-brand-sticker")).toBe(initialLaunchId);
  expect(wordmark.element().textContent).toBe("XTWork!");

  const textSpan = wordmark.element().querySelector(".xtwork-brand-wordmark");
  expect(textSpan).not.toBeNull();
  const svg = wordmark.element().querySelector("svg");
  expect(svg).not.toBeNull();
  expect(svg?.getAttribute("width")).toBe("21");

  const pinnedTarget = TRAZO_CURATED_STICKERS[5]!;
  setBrandStickerPreference({ mode: "pinned", stickerId: pinnedTarget.id });
  await expect.element(wordmark).toHaveAttribute("data-brand-mode", "pinned");
  await expect.element(wordmark).toHaveAttribute("data-brand-sticker", pinnedTarget.id);
  expect(wordmark.element().querySelector("svg")).not.toBeNull();

  setBrandStickerPreference({ mode: "classic" });
  await expect.element(wordmark).toHaveAttribute("data-brand-mode", "classic");
  await expect.element(wordmark).toHaveAttribute("data-brand-sticker", "classic");
  expect(wordmark.element().querySelector("svg")).toBeNull();
  const classicImg = wordmark.element().querySelector("img");
  expect(classicImg).not.toBeNull();
  expect(classicImg?.getAttribute("src")).toBe("/favicon-32x32.png");
});

it("drives XtworkBrandStickerRow live preview, shuffle, category filter tabs, pinning, and reset", async () => {
  await page.viewport(1280, 900);
  const initialLaunchId = resolveLaunchBrandStickerId(() => 0);

  await using _screen = await render(
    <div className="p-6">
      <div data-testid="mock-sidebar-brand">
        <XtworkBrandWordmark size="sidebar" />
      </div>
      <XtworkBrandStickerRow />
    </div>,
    { router: "/settings/appearance" },
  );

  const sidebarWordmark = page
    .getByTestId("mock-sidebar-brand")
    .getByTestId("xtwork-brand-wordmark");
  const previewContainer = page.getByTestId("brand-sticker-preview");
  const previewWordmark = previewContainer.getByTestId("xtwork-brand-wordmark");
  const shuffleButton = page.getByTestId("brand-sticker-shuffle");
  const resetButton = page.getByRole("button", { name: "恢复默认启动随机贴纸" });

  await expect.element(previewWordmark).toBeVisible();
  await expect.element(previewWordmark).toHaveAttribute("data-brand-mode", "random");
  await expect.element(previewWordmark).toHaveAttribute("data-brand-sticker", initialLaunchId);
  await expect.element(sidebarWordmark).toHaveAttribute("data-brand-sticker", initialLaunchId);
  await expect.element(shuffleButton).toBeVisible();
  await expect.element(resetButton).not.toBeInTheDocument();

  await userEvent.click(shuffleButton);
  await expect.element(previewWordmark).not.toHaveAttribute("data-brand-sticker", initialLaunchId);
  const afterShuffleId = previewWordmark.element().getAttribute("data-brand-sticker");
  expect(afterShuffleId).not.toBeNull();
  expect(afterShuffleId).not.toBe(initialLaunchId);
  await expect.element(sidebarWordmark).toHaveAttribute("data-brand-sticker", afterShuffleId!);

  await userEvent.click(page.getByRole("radio", { name: "固定贴纸" }));
  await expect.element(previewWordmark).toHaveAttribute("data-brand-mode", "pinned");
  await expect.element(previewWordmark).toHaveAttribute("data-brand-sticker", afterShuffleId!);
  await expect.element(sidebarWordmark).toHaveAttribute("data-brand-sticker", afterShuffleId!);
  await expect.element(shuffleButton).not.toBeInTheDocument();
  await expect.element(resetButton).toBeVisible();

  await userEvent.click(resetButton);
  await expect.element(previewWordmark).toHaveAttribute("data-brand-mode", "random");
  await expect.element(shuffleButton).toBeVisible();

  const picker = page.getByTestId("brand-sticker-picker");
  expect(picker.element().querySelectorAll('[data-testid^="brand-sticker-option-"]').length).toBe(
    41,
  );
  const exclamationOption = page.getByTestId("brand-sticker-option-exclamation-mark");
  await expect.element(exclamationOption).toBeVisible();
  expect(exclamationOption.element().querySelector("svg")).not.toBeNull();

  const crittersTab = page.getByTestId("brand-sticker-group-critters");
  await userEvent.click(crittersTab);
  await expect.element(crittersTab).toHaveAttribute("aria-selected", "true");
  expect(picker.element().querySelectorAll('[data-testid^="brand-sticker-option-"]').length).toBe(
    8,
  );

  const heartCatOption = page.getByTestId("brand-sticker-option-heart-cat");
  await expect.element(heartCatOption).toBeVisible();
  await userEvent.click(heartCatOption);

  await expect.element(heartCatOption).toHaveAttribute("aria-pressed", "true");
  await expect.element(previewWordmark).toHaveAttribute("data-brand-mode", "pinned");
  await expect.element(previewWordmark).toHaveAttribute("data-brand-sticker", "heart-cat");
  await expect.element(sidebarWordmark).toHaveAttribute("data-brand-mode", "pinned");
  await expect.element(sidebarWordmark).toHaveAttribute("data-brand-sticker", "heart-cat");
  await expect.element(shuffleButton).not.toBeInTheDocument();
  await expect.element(resetButton).toBeVisible();
  expect(window.localStorage.getItem(XTWORK_BRAND_STICKER_STORAGE_KEY)).toBe("pinned:heart-cat");

  await userEvent.click(page.getByRole("radio", { name: "经典图标" }));
  await expect.element(previewWordmark).toHaveAttribute("data-brand-mode", "classic");
  await expect.element(previewWordmark).toHaveAttribute("data-brand-sticker", "classic");
  await expect.element(sidebarWordmark).toHaveAttribute("data-brand-sticker", "classic");
  await expect.element(page.getByTestId("brand-sticker-status")).toHaveTextContent("经典小瞳图标");

  await userEvent.click(resetButton);
  await expect.element(previewWordmark).toHaveAttribute("data-brand-mode", "random");
  await expect.element(sidebarWordmark).toHaveAttribute("data-brand-mode", "random");
  await expect.element(shuffleButton).toBeVisible();
  await expect.element(resetButton).not.toBeInTheDocument();
  expect(window.localStorage.getItem(XTWORK_BRAND_STICKER_STORAGE_KEY)).toBe("random");
});
