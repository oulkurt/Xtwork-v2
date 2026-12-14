import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { TRAZO_CURATED_STICKERS } from "../vendor/brand-assets/trazo.mjs";
import {
  DEFAULT_XTWORK_BRAND_STICKER_PREFERENCE,
  XTWORK_BRAND_STICKER_LAST_LAUNCH_KEY,
  XTWORK_BRAND_STICKER_SESSION_KEY,
  XTWORK_BRAND_STICKER_STORAGE_KEY,
  __resetLaunchBrandStickerForTests,
  parseBrandStickerPreference,
  readBrandStickerPreference,
  rerollLaunchBrandSticker,
  resolveActiveBrandSticker,
  resolveLaunchBrandStickerId,
  serializeBrandStickerPreference,
  setBrandStickerPreference,
  subscribeBrandSticker,
} from "./brandStickerPreference";

function createMemoryStorage(): { readonly map: Map<string, string>; readonly storage: Storage } {
  const map = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
  return { map, storage };
}

function installMockWindowStorage() {
  const local = createMemoryStorage();
  const session = createMemoryStorage();
  const target = new EventTarget();

  vi.stubGlobal("localStorage", local.storage);
  vi.stubGlobal("sessionStorage", session.storage);
  vi.stubGlobal("window", {
    localStorage: local.storage,
    sessionStorage: session.storage,
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
  });

  return { local, session, target };
}

describe("brandStickerPreference", () => {
  beforeEach(() => {
    installMockWindowStorage();
    __resetLaunchBrandStickerForTests();
  });

  afterEach(() => {
    __resetLaunchBrandStickerForTests();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("defaults to random mode and parses and serializes valid preferences", () => {
    expect(readBrandStickerPreference()).toEqual(DEFAULT_XTWORK_BRAND_STICKER_PREFERENCE);
    expect(parseBrandStickerPreference(null)).toEqual({ mode: "random" });
    expect(parseBrandStickerPreference(undefined)).toEqual({ mode: "random" });
    expect(parseBrandStickerPreference("")).toEqual({ mode: "random" });
    expect(parseBrandStickerPreference("random")).toEqual({ mode: "random" });
    expect(parseBrandStickerPreference("classic")).toEqual({ mode: "classic" });

    const firstId = TRAZO_CURATED_STICKERS[0]!.id;
    const lastId = TRAZO_CURATED_STICKERS[TRAZO_CURATED_STICKERS.length - 1]!.id;
    expect(parseBrandStickerPreference(`pinned:${firstId}`)).toEqual({
      mode: "pinned",
      stickerId: firstId,
    });
    expect(parseBrandStickerPreference(`pinned:${lastId}`)).toEqual({
      mode: "pinned",
      stickerId: lastId,
    });

    expect(serializeBrandStickerPreference({ mode: "random" })).toBe("random");
    expect(serializeBrandStickerPreference({ mode: "classic" })).toBe("classic");
    expect(serializeBrandStickerPreference({ mode: "pinned", stickerId: firstId })).toBe(
      `pinned:${firstId}`,
    );
  });

  it("falls back to random for unknown IDs and rejects forbidden characters", () => {
    expect(parseBrandStickerPreference("pinned:does-not-exist")).toEqual({ mode: "random" });
    expect(parseBrandStickerPreference("pinned:../solid-star")).toEqual({ mode: "random" });
    expect(parseBrandStickerPreference("pinned:solid-star/extra")).toEqual({ mode: "random" });
    expect(parseBrandStickerPreference("pinned:solid-star?x=1")).toEqual({ mode: "random" });
    expect(parseBrandStickerPreference("pinned:SOLID-STAR")).toEqual({ mode: "random" });
    expect(parseBrandStickerPreference("pinned:solid star")).toEqual({ mode: "random" });
    expect(parseBrandStickerPreference("pinned:<script>")).toEqual({ mode: "random" });
    expect(parseBrandStickerPreference("corrupt-value")).toEqual({ mode: "random" });

    expect(
      serializeBrandStickerPreference({ mode: "pinned", stickerId: "../solid-star" }),
    ).toBe("random");
    expect(
      serializeBrandStickerPreference({ mode: "pinned", stickerId: "nonexistent-sticker" }),
    ).toBe("random");
  });

  it("returns referentially stable snapshots until preference changes", () => {
    const firstId = TRAZO_CURATED_STICKERS[0]!.id;
    setBrandStickerPreference({ mode: "pinned", stickerId: firstId });
    const snapshotA = readBrandStickerPreference();
    const snapshotB = readBrandStickerPreference();
    expect(snapshotA).toBe(snapshotB);
    expect(window.localStorage.getItem(XTWORK_BRAND_STICKER_STORAGE_KEY)).toBe(
      `pinned:${firstId}`,
    );

    setBrandStickerPreference({ mode: "classic" });
    const snapshotC = readBrandStickerPreference();
    expect(snapshotC).not.toBe(snapshotA);
    expect(snapshotC).toEqual({ mode: "classic" });
  });

  it("persists launch sticker in sessionStorage and avoids repeating previous launch", () => {
    const firstLaunch = resolveLaunchBrandStickerId(() => 0);
    expect(firstLaunch).toBe(TRAZO_CURATED_STICKERS[0]!.id);
    expect(window.sessionStorage.getItem(XTWORK_BRAND_STICKER_SESSION_KEY)).toBe(firstLaunch);
    expect(window.localStorage.getItem(XTWORK_BRAND_STICKER_LAST_LAUNCH_KEY)).toBe(firstLaunch);

    expect(resolveLaunchBrandStickerId(() => 0.9)).toBe(firstLaunch);

    __resetLaunchBrandStickerForTests();
    expect(resolveLaunchBrandStickerId(() => 0.9)).toBe(firstLaunch);

    window.sessionStorage.removeItem(XTWORK_BRAND_STICKER_SESSION_KEY);
    __resetLaunchBrandStickerForTests();
    const secondLaunch = resolveLaunchBrandStickerId(() => 0);
    expect(secondLaunch).not.toBe(firstLaunch);
    expect(secondLaunch).toBe(TRAZO_CURATED_STICKERS[1]!.id);
    expect(window.sessionStorage.getItem(XTWORK_BRAND_STICKER_SESSION_KEY)).toBe(secondLaunch);
    expect(window.localStorage.getItem(XTWORK_BRAND_STICKER_LAST_LAUNCH_KEY)).toBe(secondLaunch);
  });

  it("rerolls to a different sticker and notifies subscribers", () => {
    const initial = resolveLaunchBrandStickerId(() => 0);
    const onChange = vi.fn();
    const unsubscribe = subscribeBrandSticker(onChange);

    const rerolled = rerollLaunchBrandSticker(() => 0);
    expect(rerolled).not.toBe(initial);
    expect(window.sessionStorage.getItem(XTWORK_BRAND_STICKER_SESSION_KEY)).toBe(rerolled);
    expect(window.localStorage.getItem(XTWORK_BRAND_STICKER_LAST_LAUNCH_KEY)).toBe(rerolled);
    expect(onChange).toHaveBeenCalledTimes(1);

    const rerolledAgain = rerollLaunchBrandSticker(() => 0);
    expect(rerolledAgain).not.toBe(rerolled);
    expect(onChange).toHaveBeenCalledTimes(2);

    unsubscribe();
    rerollLaunchBrandSticker(() => 0.5);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("resolves active sticker across random, pinned, and classic modes", () => {
    const first = TRAZO_CURATED_STICKERS[0]!;
    const second = TRAZO_CURATED_STICKERS[1]!;

    expect(resolveActiveBrandSticker({ mode: "classic" }, first.id)).toBeNull();
    expect(resolveActiveBrandSticker({ mode: "pinned", stickerId: second.id }, first.id)).toBe(
      second,
    );
    expect(resolveActiveBrandSticker({ mode: "random" }, second.id)).toBe(second);
    expect(resolveActiveBrandSticker({ mode: "random" }, "unknown-id")).toBe(first);
  });
});
