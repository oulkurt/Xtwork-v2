import "~/index.css";
import "../xtwork/xtworkMotion.css";
import "../xtwork/xtworkMaterials.css";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import {
  BUBBLE_MATERIAL_STORAGE_KEY,
  resetVisualMaterials,
  SURFACE_MATERIAL_STORAGE_KEY,
} from "../xtwork/xtworkVisualMaterials";
import { XtworkVisualMaterialsSection } from "./XtworkVisualMaterialsSection";

beforeEach(() => {
  window.localStorage.removeItem(BUBBLE_MATERIAL_STORAGE_KEY);
  window.localStorage.removeItem(SURFACE_MATERIAL_STORAGE_KEY);
  resetVisualMaterials();
});

afterEach(() => {
  window.localStorage.removeItem(BUBBLE_MATERIAL_STORAGE_KEY);
  window.localStorage.removeItem(SURFACE_MATERIAL_STORAGE_KEY);
  resetVisualMaterials();
  vi.restoreAllMocks();
});

it("renders 5 bubble and 2 surface options, supports click & roving keyboard selection, reset, and keeps floatActions unclipped", async () => {
  await page.viewport(1280, 900);

  await using _screen = await render(
    <div className="p-6">
      <XtworkVisualMaterialsSection />
      <div className="mt-8 flex justify-end px-20">
        <div
          data-user-message-bubble=""
          className="relative min-w-0 max-w-[80%] rounded-2xl bg-message p-3 text-message-foreground"
        >
          <div data-user-message-body="true">测试消息气泡与悬浮按钮</div>
          <div
            data-testid="mock-float-actions"
            className="absolute end-full top-1/2 me-2 flex -translate-y-1/2 items-center gap-1"
          >
            <button type="button">复制</button>
          </div>
        </div>
      </div>
      <div data-testid="mock-dropdown-glass" className="dropdown-glass mt-4 rounded-xl p-3">
        悬浮菜单测试
      </div>
      <div
        data-testid="mock-floating-card"
        className="xtwork-floating-card mt-4 rounded-2xl border border-border/75 bg-card/85 p-3"
      >
        领航员卡片测试
      </div>
    </div>,
    { router: "/settings/appearance" },
  );

  for (const label of ["纯色", "轻雾玻璃", "流光渐变", "拟物立体", "果冻光泽"]) {
    await expect.element(page.getByRole("radio", { name: label })).toBeVisible();
  }
  for (const label of ["经典通透", "液态玻璃"]) {
    await expect.element(page.getByRole("radio", { name: label })).toBeVisible();
  }

  expect(document.documentElement.dataset.xtworkBubbleMaterial).toBe("solid");
  expect(document.documentElement.dataset.xtworkSurfaceMaterial).toBe("standard");

  const solidReset = page.getByRole("button", { name: "恢复默认聊天消息气泡材质" });
  const surfaceReset = page.getByRole("button", { name: "恢复默认悬浮卡片与浮层材质" });
  await expect.element(solidReset).not.toBeInTheDocument();
  await expect.element(surfaceReset).not.toBeInTheDocument();

  const cirrusRadio = page.getByRole("radio", { name: "轻雾玻璃" });
  await userEvent.click(cirrusRadio);
  expect(document.documentElement.dataset.xtworkBubbleMaterial).toBe("cirrus");
  expect(window.localStorage.getItem(BUBBLE_MATERIAL_STORAGE_KEY)).toBe("cirrus");
  await expect.element(solidReset).toBeVisible();

  (cirrusRadio.element() as HTMLElement).focus();
  await userEvent.keyboard("{ArrowRight}");
  expect(document.documentElement.dataset.xtworkBubbleMaterial).toBe("gradient");
  expect(document.activeElement?.getAttribute("data-bubble-material-option")).toBe("gradient");

  await userEvent.keyboard("{ArrowRight}");
  expect(document.documentElement.dataset.xtworkBubbleMaterial).toBe("skeuo");

  await userEvent.keyboard("{ArrowRight}");
  expect(document.documentElement.dataset.xtworkBubbleMaterial).toBe("aqua");

  await userEvent.keyboard("{Home}");
  expect(document.documentElement.dataset.xtworkBubbleMaterial).toBe("solid");

  await userEvent.click(page.getByTestId("visual-materials-replay-preview"));
  await expect.element(page.getByTestId("visual-materials-live-preview")).toBeVisible();

  const bubbleEl = document.querySelector("[data-user-message-bubble]") as HTMLElement;
  const floatActionsEl = document.querySelector('[data-testid="mock-float-actions"]') as HTMLElement;

  const materialLabels: ReadonlyArray<readonly [string, string]> = [
    ["cirrus", "轻雾玻璃"],
    ["gradient", "流光渐变"],
    ["skeuo", "拟物立体"],
    ["aqua", "果冻光泽"],
  ];

  const materialSignatures = new Set<string>();
  for (const [material, label] of materialLabels) {
    await userEvent.click(page.getByRole("radio", { name: label }));
    expect(document.documentElement.dataset.xtworkBubbleMaterial).toBe(material);

    const style = window.getComputedStyle(bubbleEl);
    expect(style.overflowX).toBe("visible");
    expect(style.overflowY).toBe("visible");

    const bubbleRect = bubbleEl.getBoundingClientRect();
    const actionsRect = floatActionsEl.getBoundingClientRect();
    expect(actionsRect.width).toBeGreaterThan(0);
    expect(actionsRect.height).toBeGreaterThan(0);
    expect(actionsRect.right).toBeLessThanOrEqual(bubbleRect.left + 1);

    materialSignatures.add(
      `${style.backgroundImage}|${style.backdropFilter}|${style.boxShadow}`,
    );
  }
  expect(materialSignatures.size).toBe(4);

  const dropdownEl = document.querySelector('[data-testid="mock-dropdown-glass"]') as HTMLElement;
  const cardEl = document.querySelector('[data-testid="mock-floating-card"]') as HTMLElement;
  const beforeShadow = window.getComputedStyle(cardEl).boxShadow;

  await userEvent.click(page.getByRole("radio", { name: "液态玻璃" }));
  expect(document.documentElement.dataset.xtworkSurfaceMaterial).toBe("liquid-glass");
  expect(window.localStorage.getItem(SURFACE_MATERIAL_STORAGE_KEY)).toBe("liquid-glass");
  await expect.element(surfaceReset).toBeVisible();

  const dropdownStyle = window.getComputedStyle(dropdownEl);
  const cardStyle = window.getComputedStyle(cardEl);
  expect(dropdownStyle.backdropFilter).toContain("saturate");
  expect(cardStyle.boxShadow).not.toBe(beforeShadow);

  await userEvent.click(solidReset);
  await userEvent.click(surfaceReset);
  expect(document.documentElement.dataset.xtworkBubbleMaterial).toBe("solid");
  expect(document.documentElement.dataset.xtworkSurfaceMaterial).toBe("standard");
  await expect.element(solidReset).not.toBeInTheDocument();
  await expect.element(surfaceReset).not.toBeInTheDocument();
});
