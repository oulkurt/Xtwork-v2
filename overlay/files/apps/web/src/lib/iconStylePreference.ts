import { useSyncExternalStore } from "react";

export type XtworkIconStyle = "solid-tint" | "outline";

export const XTWORK_ICON_STYLE_STORAGE_KEY = "xtwork:icon-style:v1";
export const DEFAULT_XTWORK_ICON_STYLE: XtworkIconStyle = "solid-tint";

const listeners = new Set<() => void>();

export function parseIconStyle(value: string | null | undefined): XtworkIconStyle {
  return value === "outline" ? "outline" : "solid-tint";
}

export function readIconStylePreference(): XtworkIconStyle {
  if (typeof window === "undefined") return DEFAULT_XTWORK_ICON_STYLE;
  try {
    return parseIconStyle(window.localStorage.getItem(XTWORK_ICON_STYLE_STORAGE_KEY));
  } catch {
    return DEFAULT_XTWORK_ICON_STYLE;
  }
}

export function applyIconStyle(style: XtworkIconStyle): void {
  if (typeof document === "undefined" || !document.documentElement) return;
  if (style === "outline") {
    document.documentElement.dataset.xtworkIconStyle = "outline";
  } else {
    delete document.documentElement.dataset.xtworkIconStyle;
  }
}

export function setIconStylePreference(style: XtworkIconStyle): void {
  const normalized = parseIconStyle(style);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(XTWORK_ICON_STYLE_STORAGE_KEY, normalized);
    } catch {}
  }
  applyIconStyle(normalized);
  for (const listener of listeners) {
    listener();
  }
}

function subscribeIconStyle(listener: () => void): () => void {
  listeners.add(listener);
  if (typeof window === "undefined") {
    return () => {
      listeners.delete(listener);
    };
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key !== XTWORK_ICON_STYLE_STORAGE_KEY) return;
    applyIconStyle(readIconStylePreference());
    listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function useIconStylePreference(): readonly [
  XtworkIconStyle,
  (next: XtworkIconStyle) => void,
] {
  const value = useSyncExternalStore(
    subscribeIconStyle,
    readIconStylePreference,
    () => DEFAULT_XTWORK_ICON_STYLE,
  );
  return [value, setIconStylePreference] as const;
}

if (typeof document !== "undefined") {
  applyIconStyle(readIconStylePreference());
}
