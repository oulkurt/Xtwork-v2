import "~/index.css";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  AlertCircleIcon,
  createLucideIcon,
  FolderOpenIcon,
  Layers3,
  Loader2Icon,
  SettingsIcon,
  StarIcon,
  Trash2Icon,
} from "lucide-react";
import { lucideIconByName } from "~/lib/lucideIconByName";
import { applyIconStyle, setIconStylePreference } from "~/lib/iconStylePreference";
import { applyThemePalette } from "~/themePalette";
import { KubaiHeroIcon } from "./ui/KubaiHeroIcon";
import { render } from "../../test/render";

const CustomGlyph = createLucideIcon("custom-glyph", [
  ["circle", { cx: "12", cy: "12", r: "8", key: "ring" }],
]);

describe("Kubai icons appearance unification", () => {
  afterEach(() => {
    applyThemePalette("light", "light");
    document.documentElement.classList.remove("dark");
    setIconStylePreference("solid-tint");
    applyIconStyle("solid-tint");
  });

  it("renders Kubai Line solid-tint SVGs through lucide-react imports and aliases", async () => {
    const view = await render(
      <div>
        <button type="button" data-testid="btn-folder">
          <FolderOpenIcon className="size-4" />
          Open
        </button>
        <Trash2Icon data-testid="alias-trash" className="size-4" />
        <AlertCircleIcon data-testid="alias-alert" className="size-4 text-destructive" />
        <Loader2Icon data-testid="alias-loader" className="size-4 animate-spin" />
        <StarIcon data-testid="filled-star" className="size-4 fill-current text-warning" />
        <CustomGlyph data-testid="custom-glyph" className="size-4" />
      </div>,
    );

    const folderSvg = view.container.querySelector('[data-testid="btn-folder"] svg');
    expect(folderSvg).not.toBeNull();
    expect(folderSvg?.classList.contains("kubai-icon")).toBe(true);
    expect(folderSvg?.classList.contains("kubai-line")).toBe(true);
    expect(folderSvg?.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(folderSvg?.innerHTML).toContain("--kl-fill");

    const trashSvg = view.container.querySelector('[data-testid="alias-trash"]');
    expect(trashSvg?.classList.contains("kubai-icon-trash")).toBe(true);

    const alertSvg = view.container.querySelector('[data-testid="alias-alert"]');
    expect(alertSvg?.classList.contains("kubai-icon-circle-alert")).toBe(true);

    const loaderSvg = view.container.querySelector('[data-testid="alias-loader"]');
    expect(loaderSvg?.classList.contains("kubai-icon-loader-circle")).toBe(true);

    const customSvg = view.container.querySelector('[data-testid="custom-glyph"]');
    expect(customSvg?.classList.contains("kubai-icon-custom-glyph")).toBe(true);
    expect(customSvg?.querySelector("circle")).not.toBeNull();

    expect(lucideIconByName("layers-3")).toBe(Layers3);
    expect(lucideIconByName("create-lucide-icon")).toBeUndefined();
  });

  it("tracks all built-in Appearance palettes across light and dark modes", async () => {
    const view = await render(
      <div>
        <SettingsIcon data-testid="neutral-icon" className="size-4" />
        <button type="button" data-slot="button" className="bg-primary text-primary-foreground">
          <FolderOpenIcon data-testid="primary-btn-icon" className="size-4" />
        </button>
        <StarIcon data-testid="star-fill" className="size-4 fill-current" />
      </div>,
    );

    const neutralIcon = view.container.querySelector('[data-testid="neutral-icon"]') as SVGElement;
    const primaryBtnIcon = view.container.querySelector(
      '[data-testid="primary-btn-icon"]',
    ) as SVGElement;
    const starFill = view.container.querySelector('[data-testid="star-fill"]') as SVGElement;

    const paletteFillColors = new Set<string>();
    const palettes = ["t3-chat", "grove", "ocean", "ember", "iris"] as const;

    for (const id of palettes) {
      applyThemePalette(id, "light");
      document.documentElement.classList.remove("dark");
      const lightStyle = getComputedStyle(neutralIcon);
      expect(lightStyle.getPropertyValue("--kl-bg").trim()).not.toBe("");
      const lightFill = lightStyle.getPropertyValue("--kl-fill").trim();
      expect(lightFill).not.toBe("");
      paletteFillColors.add(lightFill);

      applyThemePalette(id, "dark");
      document.documentElement.classList.add("dark");
      const darkStyle = getComputedStyle(neutralIcon);
      expect(darkStyle.getPropertyValue("--kl-bg").trim()).not.toBe("#ffffff");
      expect(darkStyle.getPropertyValue("--kl-fill").trim()).not.toBe("");
    }

    expect(paletteFillColors.size).toBeGreaterThanOrEqual(1);
    expect(getComputedStyle(primaryBtnIcon).getPropertyValue("--kl-fill").trim()).toContain(
      "currentColor",
    );
    expect(getComputedStyle(starFill).getPropertyValue("--kl-fill").trim()).toBe("currentColor");
  });

  it("switches global icon style between solid-tint and outline while keeping fill-current and Layered hero icons intact", async () => {
    const view = await render(
      <div>
        <SettingsIcon data-testid="switch-neutral" className="size-4" />
        <button type="button" data-slot="button" className="bg-primary text-primary-foreground">
          <FolderOpenIcon data-testid="switch-primary" className="size-4" />
        </button>
        <StarIcon data-testid="switch-star" className="size-4 fill-current" />
        <KubaiHeroIcon name="lightbulb" size={36} className="hero-bulb" />
      </div>,
    );

    const neutralIcon = view.container.querySelector('[data-testid="switch-neutral"]') as SVGElement;
    const primaryIcon = view.container.querySelector('[data-testid="switch-primary"]') as SVGElement;
    const starIcon = view.container.querySelector('[data-testid="switch-star"]') as SVGElement;
    const heroIcon = view.container.querySelector(".hero-bulb") as SVGElement;

    applyThemePalette("t3-chat", "light");
    setIconStylePreference("outline");
    expect(document.documentElement.dataset.xtworkIconStyle).toBe("outline");
    expect(getComputedStyle(neutralIcon).getPropertyValue("--kl-fill").trim()).toBe("transparent");
    expect(getComputedStyle(primaryIcon).getPropertyValue("--kl-fill").trim()).toBe("transparent");
    expect(getComputedStyle(starIcon).getPropertyValue("--kl-fill").trim()).toBe("currentColor");

    setIconStylePreference("solid-tint");
    expect(document.documentElement.dataset.xtworkIconStyle).toBeUndefined();
    expect(getComputedStyle(neutralIcon).getPropertyValue("--kl-fill").trim()).not.toBe("transparent");

    expect(heroIcon).not.toBeNull();
    expect(heroIcon.classList.contains("kubai-icon-lightbulb")).toBe(true);
    expect(heroIcon.style.color).toBe("var(--ring, var(--primary))");
  });
});
