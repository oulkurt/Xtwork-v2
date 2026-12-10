import { useSyncExternalStore } from "react";
import {
  TRAZO_CURATED_STICKERS,
  findCuratedTrazoSticker,
  type CuratedTrazoStickerEntry,
} from "../vendor/brand-assets/trazo.mjs";

export type XtworkBrandStickerPreference =
  | { readonly mode: "random" }
  | { readonly mode: "pinned"; readonly stickerId: string }
  | { readonly mode: "classic" };

export const XTWORK_BRAND_STICKER_STORAGE_KEY = "xtwork:brand-sticker:v1";
export const XTWORK_BRAND_STICKER_SESSION_KEY = "xtwork:brand-sticker-launch:v1";
export const XTWORK_BRAND_STICKER_LAST_LAUNCH_KEY = "xtwork:brand-sticker-last-launch:v1";

export const DEFAULT_XTWORK_BRAND_STICKER_PREFERENCE: XtworkBrandStickerPreference = {
  mode: "random",
};

const CLASSIC_BRAND_STICKER_PREFERENCE: XtworkBrandStickerPreference = {
  mode: "classic",
};

const VALID_STICKER_ID_PATTERN = /^[a-z0-9-]+$/;
const FALLBACK_STICKER = TRAZO_CURATED_STICKERS[0]!;

const listeners = new Set<() => void>();

let launchStickerId: string | null = null;
let cachedRawPreference: string | null | undefined;
let cachedPreference: XtworkBrandStickerPreference = DEFAULT_XTWORK_BRAND_STICKER_PREFERENCE;

function isValidCuratedStickerId(id: string | null | undefined): id is string {
  if (typeof id !== "string" || !VALID_STICKER_ID_PATTERN.test(id)) {
    return false;
  }
  return findCuratedTrazoSticker(id) !== undefined;
}

function readValidSessionStickerId(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const stored = window.sessionStorage.getItem(XTWORK_BRAND_STICKER_SESSION_KEY);
    return isValidCuratedStickerId(stored) ? stored : null;
  } catch {
    return null;
  }
}

function readLastLaunchStickerId(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const stored = window.localStorage.getItem(XTWORK_BRAND_STICKER_LAST_LAUNCH_KEY);
    return isValidCuratedStickerId(stored) ? stored : null;
  } catch {
    return null;
  }
}

function persistLaunchStickerId(id: string): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(XTWORK_BRAND_STICKER_SESSION_KEY, id);
  } catch {}
  try {
    window.localStorage.setItem(XTWORK_BRAND_STICKER_LAST_LAUNCH_KEY, id);
  } catch {}
}

function pickRandomStickerId(excludeId: string | null, random: () => number = Math.random): string {
  const candidates = excludeId
    ? TRAZO_CURATED_STICKERS.filter((entry) => entry.id !== excludeId)
    : TRAZO_CURATED_STICKERS;
  const pool = candidates.length > 0 ? candidates : TRAZO_CURATED_STICKERS;
  const raw = random();
  const clamped = Number.isFinite(raw) ? Math.min(Math.max(raw, 0), 0.999999999999) : 0;
  const index = Math.floor(clamped * pool.length);
  return pool[index]?.id ?? FALLBACK_STICKER.id;
}

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function parseBrandStickerPreference(
  value: string | null | undefined,
): XtworkBrandStickerPreference {
  if (value === "classic") {
    return CLASSIC_BRAND_STICKER_PREFERENCE;
  }
  if (typeof value === "string" && value.startsWith("pinned:")) {
    const id = value.slice("pinned:".length);
    if (isValidCuratedStickerId(id)) {
      return { mode: "pinned", stickerId: id };
    }
  }
  return DEFAULT_XTWORK_BRAND_STICKER_PREFERENCE;
}

export function serializeBrandStickerPreference(
  preference: XtworkBrandStickerPreference,
): string {
  if (preference.mode === "classic") {
    return "classic";
  }
  if (preference.mode === "pinned" && isValidCuratedStickerId(preference.stickerId)) {
    return `pinned:${preference.stickerId}`;
  }
  return "random";
}

export function readBrandStickerPreference(): XtworkBrandStickerPreference {
  if (typeof window === "undefined") {
    return DEFAULT_XTWORK_BRAND_STICKER_PREFERENCE;
  }
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(XTWORK_BRAND_STICKER_STORAGE_KEY);
  } catch {
    return DEFAULT_XTWORK_BRAND_STICKER_PREFERENCE;
  }
  if (raw === cachedRawPreference) {
    return cachedPreference;
  }
  const parsed = parseBrandStickerPreference(raw);
  cachedRawPreference = raw;
  cachedPreference = parsed;
  return parsed;
}

export function setBrandStickerPreference(preference: XtworkBrandStickerPreference): void {
  const serialized = serializeBrandStickerPreference(preference);
  const normalized = parseBrandStickerPreference(serialized);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(XTWORK_BRAND_STICKER_STORAGE_KEY, serialized);
    } catch {}
  }
  cachedRawPreference = serialized;
  cachedPreference = normalized;
  notifyListeners();
}

export function resolveLaunchBrandStickerId(random?: () => number): string {
  if (isValidCuratedStickerId(launchStickerId)) {
    return launchStickerId;
  }
  const fromSession = readValidSessionStickerId();
  if (fromSession !== null) {
    launchStickerId = fromSession;
    return fromSession;
  }
  const lastLaunchId = readLastLaunchStickerId();
  const picked = pickRandomStickerId(lastLaunchId, random);
  launchStickerId = picked;
  persistLaunchStickerId(picked);
  return picked;
}

export function rerollLaunchBrandSticker(random?: () => number): string {
  const currentId =
    (isValidCuratedStickerId(launchStickerId) ? launchStickerId : null) ??
    readValidSessionStickerId() ??
    readLastLaunchStickerId();
  const nextId = pickRandomStickerId(currentId, random);
  launchStickerId = nextId;
  persistLaunchStickerId(nextId);
  notifyListeners();
  return nextId;
}

export function __resetLaunchBrandStickerForTests(): void {
  launchStickerId = null;
  cachedRawPreference = undefined;
  cachedPreference = DEFAULT_XTWORK_BRAND_STICKER_PREFERENCE;
}

export function resolveActiveBrandSticker(
  preference: XtworkBrandStickerPreference,
  launchId: string,
): CuratedTrazoStickerEntry | null {
  if (preference.mode === "classic") {
    return null;
  }
  if (preference.mode === "pinned") {
    return findCuratedTrazoSticker(preference.stickerId) ?? FALLBACK_STICKER;
  }
  return findCuratedTrazoSticker(launchId) ?? FALLBACK_STICKER;
}

export function subscribeBrandSticker(listener: () => void): () => void {
  listeners.add(listener);
  if (typeof window === "undefined") {
    return () => {
      listeners.delete(listener);
    };
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== XTWORK_BRAND_STICKER_STORAGE_KEY) {
      return;
    }
    cachedRawPreference = undefined;
    listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

function getLaunchBrandStickerSnapshot(): string {
  return resolveLaunchBrandStickerId();
}

export function useBrandStickerPreference(): readonly [
  XtworkBrandStickerPreference,
  (next: XtworkBrandStickerPreference) => void,
] {
  const value = useSyncExternalStore(
    subscribeBrandSticker,
    readBrandStickerPreference,
    () => DEFAULT_XTWORK_BRAND_STICKER_PREFERENCE,
  );
  return [value, setBrandStickerPreference] as const;
}

export function useResolvedBrandSticker(): CuratedTrazoStickerEntry | null {
  const [preference] = useBrandStickerPreference();
  const launchId = useSyncExternalStore(
    subscribeBrandSticker,
    getLaunchBrandStickerSnapshot,
    () => FALLBACK_STICKER.id,
  );
  return resolveActiveBrandSticker(preference, launchId);
}
