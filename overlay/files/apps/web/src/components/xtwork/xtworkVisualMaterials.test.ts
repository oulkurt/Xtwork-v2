import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  applyVisualMaterialsToDocument,
  BUBBLE_MATERIAL_STORAGE_KEY,
  DEFAULT_BUBBLE_MATERIAL,
  DEFAULT_SURFACE_MATERIAL,
  getVisualMaterialsSnapshot,
  hydrateXtworkVisualMaterials,
  parseBubbleMaterial,
  parseSurfaceMaterial,
  resetVisualMaterials,
  setBubbleMaterial,
  setSurfaceMaterial,
  SURFACE_MATERIAL_STORAGE_KEY,
  VISUAL_MATERIALS_CHANGED_EVENT,
  XTWORK_BUBBLE_MATERIAL_OPTIONS,
  XTWORK_SURFACE_MATERIAL_OPTIONS,
} from "./xtworkVisualMaterials";

function installMockWindowStorage() {
  const store = new Map<string, string>();
  const target = new EventTarget();
  const mockStorage: Storage = {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
  const mockDoc = {
    documentElement: {
      dataset: {} as Record<string, string>,
    },
  } as unknown as Document;

  vi.stubGlobal("localStorage", mockStorage);
  vi.stubGlobal("document", mockDoc);
  vi.stubGlobal("window", {
    localStorage: mockStorage,
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
  });

  return { store, target, mockDoc };
}

describe("xtworkVisualMaterials", () => {
  beforeEach(() => {
    installMockWindowStorage();
    resetVisualMaterials();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("parses valid material names and safely falls back on unknown or corrupt values", () => {
    expect(parseBubbleMaterial("solid")).toBe("solid");
    expect(parseBubbleMaterial("cirrus")).toBe("cirrus");
    expect(parseBubbleMaterial("gradient")).toBe("gradient");
    expect(parseBubbleMaterial("skeuo")).toBe("skeuo");
    expect(parseBubbleMaterial("aqua")).toBe("aqua");
    expect(parseBubbleMaterial("pixel")).toBe(DEFAULT_BUBBLE_MATERIAL);
    expect(parseBubbleMaterial("")).toBe(DEFAULT_BUBBLE_MATERIAL);
    expect(parseBubbleMaterial(null)).toBe(DEFAULT_BUBBLE_MATERIAL);
    expect(parseBubbleMaterial(undefined)).toBe(DEFAULT_BUBBLE_MATERIAL);
    expect(parseBubbleMaterial(42)).toBe(DEFAULT_BUBBLE_MATERIAL);

    expect(parseSurfaceMaterial("standard")).toBe("standard");
    expect(parseSurfaceMaterial("liquid-glass")).toBe("liquid-glass");
    expect(parseSurfaceMaterial("glass")).toBe(DEFAULT_SURFACE_MATERIAL);
    expect(parseSurfaceMaterial(null)).toBe(DEFAULT_SURFACE_MATERIAL);
    expect(parseSurfaceMaterial({})).toBe(DEFAULT_SURFACE_MATERIAL);
  });

  it("exposes 5 bubble options and 2 surface options with bilingual copy", () => {
    expect(XTWORK_BUBBLE_MATERIAL_OPTIONS.map((o) => o.id)).toEqual([
      "solid",
      "cirrus",
      "gradient",
      "skeuo",
      "aqua",
    ]);
    expect(XTWORK_SURFACE_MATERIAL_OPTIONS.map((o) => o.id)).toEqual([
      "standard",
      "liquid-glass",
    ]);
    for (const option of [...XTWORK_BUBBLE_MATERIAL_OPTIONS, ...XTWORK_SURFACE_MATERIAL_OPTIONS]) {
      expect(option.labelZh.length).toBeGreaterThan(0);
      expect(option.labelEn.length).toBeGreaterThan(0);
      expect(option.descriptionZh.length).toBeGreaterThan(0);
      expect(option.descriptionEn.length).toBeGreaterThan(0);
    }
  });

  it("hydrates from localStorage, tolerates invalid stored values, and applies DOM dataset attributes", () => {
    window.localStorage.setItem(BUBBLE_MATERIAL_STORAGE_KEY, "aqua");
    window.localStorage.setItem(SURFACE_MATERIAL_STORAGE_KEY, "liquid-glass");

    const hydrated = hydrateXtworkVisualMaterials();
    expect(hydrated).toEqual({
      bubbleMaterial: "aqua",
      surfaceMaterial: "liquid-glass",
    });
    expect(document.documentElement.dataset.xtworkBubbleMaterial).toBe("aqua");
    expect(document.documentElement.dataset.xtworkSurfaceMaterial).toBe("liquid-glass");

    window.localStorage.setItem(BUBBLE_MATERIAL_STORAGE_KEY, "corrupt-value");
    window.localStorage.setItem(SURFACE_MATERIAL_STORAGE_KEY, "unknown-surface");
    const fallback = hydrateXtworkVisualMaterials();
    expect(fallback).toEqual({
      bubbleMaterial: "solid",
      surfaceMaterial: "standard",
    });
    expect(document.documentElement.dataset.xtworkBubbleMaterial).toBe("solid");
    expect(document.documentElement.dataset.xtworkSurfaceMaterial).toBe("standard");
  });

  it("persists changes, dispatches change event, keeps stable snapshot references, and resets cleanly", () => {
    const events: unknown[] = [];
    window.addEventListener(VISUAL_MATERIALS_CHANGED_EVENT, (event) => {
      events.push((event as CustomEvent).detail);
    });

    const firstSnap = getVisualMaterialsSnapshot();
    const secondSnap = getVisualMaterialsSnapshot();
    expect(firstSnap).toBe(secondSnap);

    setBubbleMaterial("gradient");
    expect(window.localStorage.getItem(BUBBLE_MATERIAL_STORAGE_KEY)).toBe("gradient");
    expect(document.documentElement.dataset.xtworkBubbleMaterial).toBe("gradient");
    expect(events.at(-1)).toEqual({ bubbleMaterial: "gradient", surfaceMaterial: "standard" });

    setSurfaceMaterial("liquid-glass");
    expect(window.localStorage.getItem(SURFACE_MATERIAL_STORAGE_KEY)).toBe("liquid-glass");
    expect(document.documentElement.dataset.xtworkSurfaceMaterial).toBe("liquid-glass");
    expect(events.at(-1)).toEqual({ bubbleMaterial: "gradient", surfaceMaterial: "liquid-glass" });

    const reset = resetVisualMaterials();
    expect(reset).toEqual({ bubbleMaterial: "solid", surfaceMaterial: "standard" });
    expect(window.localStorage.getItem(BUBBLE_MATERIAL_STORAGE_KEY)).toBeNull();
    expect(window.localStorage.getItem(SURFACE_MATERIAL_STORAGE_KEY)).toBeNull();
    expect(document.documentElement.dataset.xtworkBubbleMaterial).toBe("solid");
    expect(document.documentElement.dataset.xtworkSurfaceMaterial).toBe("standard");
  });

  it("survives throwing localStorage without crashing", () => {
    vi.stubGlobal("window", {
      get localStorage(): Storage {
        throw new Error("storage blocked");
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    });

    expect(() => hydrateXtworkVisualMaterials()).not.toThrow();
    expect(getVisualMaterialsSnapshot()).toEqual({
      bubbleMaterial: "solid",
      surfaceMaterial: "standard",
    });
    expect(() => setBubbleMaterial("skeuo")).not.toThrow();
    expect(document.documentElement.dataset.xtworkBubbleMaterial).toBe("skeuo");

    applyVisualMaterialsToDocument({ bubbleMaterial: "cirrus", surfaceMaterial: "liquid-glass" });
    expect(document.documentElement.dataset.xtworkBubbleMaterial).toBe("cirrus");
    expect(document.documentElement.dataset.xtworkSurfaceMaterial).toBe("liquid-glass");
  });

  it("syncs cross-window storage updates to document attributes even without mounted subscribers", () => {
    hydrateXtworkVisualMaterials();
    expect(document.documentElement.dataset.xtworkBubbleMaterial).toBe("solid");
    expect(document.documentElement.dataset.xtworkSurfaceMaterial).toBe("standard");

    window.localStorage.setItem(BUBBLE_MATERIAL_STORAGE_KEY, "gradient");
    window.localStorage.setItem(SURFACE_MATERIAL_STORAGE_KEY, "liquid-glass");
    const event = new Event("storage") as Event & { key: string | null };
    Object.defineProperty(event, "key", { value: BUBBLE_MATERIAL_STORAGE_KEY });
    window.dispatchEvent(event);

    expect(document.documentElement.dataset.xtworkBubbleMaterial).toBe("gradient");
    expect(document.documentElement.dataset.xtworkSurfaceMaterial).toBe("liquid-glass");
  });
});
