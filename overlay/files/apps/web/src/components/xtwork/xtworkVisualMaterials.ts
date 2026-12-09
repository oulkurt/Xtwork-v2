import { useSyncExternalStore } from "react";

export type XtworkBubbleMaterial = "solid" | "cirrus" | "gradient" | "skeuo" | "aqua";
export type XtworkSurfaceMaterial = "standard" | "liquid-glass";

export interface XtworkVisualMaterialsSnapshot {
  readonly bubbleMaterial: XtworkBubbleMaterial;
  readonly surfaceMaterial: XtworkSurfaceMaterial;
}

export interface XtworkBubbleMaterialOption {
  readonly id: XtworkBubbleMaterial;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly tagZh: string;
  readonly tagEn: string;
  readonly descriptionZh: string;
  readonly descriptionEn: string;
}

export interface XtworkSurfaceMaterialOption {
  readonly id: XtworkSurfaceMaterial;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly tagZh: string;
  readonly tagEn: string;
  readonly descriptionZh: string;
  readonly descriptionEn: string;
}

export const DEFAULT_BUBBLE_MATERIAL: XtworkBubbleMaterial = "solid";
export const DEFAULT_SURFACE_MATERIAL: XtworkSurfaceMaterial = "standard";

export const BUBBLE_MATERIAL_STORAGE_KEY = "xtwork:bubble-material:v1";
export const SURFACE_MATERIAL_STORAGE_KEY = "xtwork:surface-material:v1";
export const VISUAL_MATERIALS_CHANGED_EVENT = "xtwork:visual-materials-changed";

export const XTWORK_BUBBLE_MATERIAL_OPTIONS: readonly XtworkBubbleMaterialOption[] = [
  {
    id: "solid",
    labelZh: "纯色",
    labelEn: "Solid",
    tagZh: "默认",
    tagEn: "Default",
    descriptionZh: "保留当前主题原生配色，阅读对比度最高、开销最小。",
    descriptionEn: "Clean theme baseline with maximum contrast for long reading.",
  },
  {
    id: "cirrus",
    labelZh: "轻雾玻璃",
    labelEn: "Cirrus",
    tagZh: "磨砂透光",
    tagEn: "Frosted",
    descriptionZh: "细微颗粒磨砂与柔光玻璃内缘，在背景上轻盈通透。",
    descriptionEn: "Translucent frosted pane with subtle grain and crisp inner rim.",
  },
  {
    id: "gradient",
    labelZh: "流光渐变",
    labelEn: "Gradient",
    tagZh: "随滚变色",
    tagEn: "Flowing",
    descriptionZh: "纵向锚定视口的青碧流光渐变，气泡随页面滚动柔和移色。",
    descriptionEn: "Viewport-anchored teal-emerald gradient that shifts as you scroll.",
  },
  {
    id: "skeuo",
    labelZh: "拟物立体",
    labelEn: "Skeuomorphic",
    tagZh: "五层触感",
    tagEn: "Tactile",
    descriptionZh: "五层明暗斜面、顶部高光与落影，呈现扎实按键立体质感。",
    descriptionEn: "Five-layer bevel with top specular rim and grounded elevation.",
  },
  {
    id: "aqua",
    labelZh: "果冻光泽",
    labelEn: "Aqua",
    tagZh: "经典高光",
    tagEn: "Glossy",
    descriptionZh: "经典果冻胶囊光泽，顶部弧面反光搭配底部透亮回弹光。",
    descriptionEn: "Glossy nostalgic capsule with curved top sheen and inner bounce light.",
  },
];

export const XTWORK_SURFACE_MATERIAL_OPTIONS: readonly XtworkSurfaceMaterialOption[] = [
  {
    id: "standard",
    labelZh: "经典通透",
    labelEn: "Standard",
    tagZh: "默认",
    tagEn: "Default",
    descriptionZh: "沿用当前主题玻璃透明度与简洁边框，稳重克制。",
    descriptionEn: "Classic translucent overlay panels with clean theme borders.",
  },
  {
    id: "liquid-glass",
    labelZh: "液态玻璃",
    labelEn: "Liquid Glass",
    tagZh: "立体折射",
    tagEn: "Refractive",
    descriptionZh: "高饱和透视着色、双向边缘高光与厚实体积投影，适用于浮层与卡片。",
    descriptionEn: "High-clarity tinted glass with directional rim highlights and slab depth.",
  },
];

const DEFAULT_SNAPSHOT: XtworkVisualMaterialsSnapshot = {
  bubbleMaterial: DEFAULT_BUBBLE_MATERIAL,
  surfaceMaterial: DEFAULT_SURFACE_MATERIAL,
};

let cachedSnapshot: XtworkVisualMaterialsSnapshot = DEFAULT_SNAPSHOT;
const listeners = new Set<() => void>();
let boundWindow: Window | null = null;
let removeWindowListeners: (() => void) | null = null;
let persistentSyncEnabled = false;
let isDispatchingInternalChange = false;

export function parseBubbleMaterial(raw: unknown): XtworkBubbleMaterial {
  if (
    raw === "solid" ||
    raw === "cirrus" ||
    raw === "gradient" ||
    raw === "skeuo" ||
    raw === "aqua"
  ) {
    return raw;
  }
  return DEFAULT_BUBBLE_MATERIAL;
}

export function parseSurfaceMaterial(raw: unknown): XtworkSurfaceMaterial {
  if (raw === "standard" || raw === "liquid-glass") {
    return raw;
  }
  return DEFAULT_SURFACE_MATERIAL;
}

function safeReadStorage(key: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeWriteStorage(key: string, value: string | null): void {
  if (typeof window === "undefined") return;
  try {
    if (value === null) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, value);
    }
  } catch {}
}

function readRawSnapshotFromStorage(): XtworkVisualMaterialsSnapshot {
  return {
    bubbleMaterial: parseBubbleMaterial(safeReadStorage(BUBBLE_MATERIAL_STORAGE_KEY)),
    surfaceMaterial: parseSurfaceMaterial(safeReadStorage(SURFACE_MATERIAL_STORAGE_KEY)),
  };
}

function snapshotsEqual(
  left: XtworkVisualMaterialsSnapshot,
  right: XtworkVisualMaterialsSnapshot,
): boolean {
  return (
    left.bubbleMaterial === right.bubbleMaterial &&
    left.surfaceMaterial === right.surfaceMaterial
  );
}

export function applyVisualMaterialsToDocument(
  snapshot: XtworkVisualMaterialsSnapshot,
  doc: Document | undefined = typeof document !== "undefined" ? document : undefined,
): void {
  if (!doc?.documentElement) return;
  doc.documentElement.dataset.xtworkBubbleMaterial = snapshot.bubbleMaterial;
  doc.documentElement.dataset.xtworkSurfaceMaterial = snapshot.surfaceMaterial;
}

export function hydrateXtworkVisualMaterials(
  doc: Document | undefined = typeof document !== "undefined" ? document : undefined,
): XtworkVisualMaterialsSnapshot {
  persistentSyncEnabled = true;
  ensureWindowListeners();
  const snapshot = getVisualMaterialsSnapshot();
  applyVisualMaterialsToDocument(snapshot, doc);
  return snapshot;
}

export function getVisualMaterialsSnapshot(): XtworkVisualMaterialsSnapshot {
  const raw = readRawSnapshotFromStorage();
  if (snapshotsEqual(cachedSnapshot, raw)) {
    return cachedSnapshot;
  }
  cachedSnapshot = raw;
  return cachedSnapshot;
}

function getServerSnapshot(): XtworkVisualMaterialsSnapshot {
  return DEFAULT_SNAPSHOT;
}

function emitListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function commitSnapshot(next: XtworkVisualMaterialsSnapshot): void {
  const changed = !snapshotsEqual(cachedSnapshot, next);
  if (changed) {
    cachedSnapshot = next;
  }
  applyVisualMaterialsToDocument(next);
  if (!changed) return;
  emitListeners();
  if (typeof window !== "undefined") {
    isDispatchingInternalChange = true;
    try {
      window.dispatchEvent(
        new CustomEvent<XtworkVisualMaterialsSnapshot>(VISUAL_MATERIALS_CHANGED_EVENT, {
          detail: next,
        }),
      );
    } finally {
      isDispatchingInternalChange = false;
    }
  }
}

export function setBubbleMaterial(value: XtworkBubbleMaterial): XtworkBubbleMaterial {
  const nextBubble = parseBubbleMaterial(value);
  safeWriteStorage(BUBBLE_MATERIAL_STORAGE_KEY, nextBubble);
  const currentSurface = parseSurfaceMaterial(safeReadStorage(SURFACE_MATERIAL_STORAGE_KEY));
  commitSnapshot({
    bubbleMaterial: nextBubble,
    surfaceMaterial: currentSurface,
  });
  return nextBubble;
}

export function setSurfaceMaterial(value: XtworkSurfaceMaterial): XtworkSurfaceMaterial {
  const nextSurface = parseSurfaceMaterial(value);
  safeWriteStorage(SURFACE_MATERIAL_STORAGE_KEY, nextSurface);
  const currentBubble = parseBubbleMaterial(safeReadStorage(BUBBLE_MATERIAL_STORAGE_KEY));
  commitSnapshot({
    bubbleMaterial: currentBubble,
    surfaceMaterial: nextSurface,
  });
  return nextSurface;
}

export function resetVisualMaterials(): XtworkVisualMaterialsSnapshot {
  safeWriteStorage(BUBBLE_MATERIAL_STORAGE_KEY, null);
  safeWriteStorage(SURFACE_MATERIAL_STORAGE_KEY, null);
  commitSnapshot(DEFAULT_SNAPSHOT);
  return DEFAULT_SNAPSHOT;
}

function syncFromExternalChange(detail?: Partial<XtworkVisualMaterialsSnapshot>): void {
  const prev = cachedSnapshot;
  const nextFromStorage = readRawSnapshotFromStorage();
  const next: XtworkVisualMaterialsSnapshot =
    detail && (detail.bubbleMaterial !== undefined || detail.surfaceMaterial !== undefined)
      ? {
          bubbleMaterial:
            detail.bubbleMaterial !== undefined
              ? parseBubbleMaterial(detail.bubbleMaterial)
              : nextFromStorage.bubbleMaterial,
          surfaceMaterial:
            detail.surfaceMaterial !== undefined
              ? parseSurfaceMaterial(detail.surfaceMaterial)
              : nextFromStorage.surfaceMaterial,
        }
      : nextFromStorage;
  if (snapshotsEqual(prev, next)) {
    applyVisualMaterialsToDocument(next);
    return;
  }
  cachedSnapshot = next;
  applyVisualMaterialsToDocument(next);
  emitListeners();
}

function ensureWindowListeners(): void {
  if (typeof window === "undefined") return;
  if (boundWindow === window && removeWindowListeners !== null) return;
  if (removeWindowListeners !== null) {
    removeWindowListeners();
    removeWindowListeners = null;
    boundWindow = null;
  }
  const currentWindow = window;
  const onStorage = (event: StorageEvent) => {
    if (
      event.key === null ||
      event.key === BUBBLE_MATERIAL_STORAGE_KEY ||
      event.key === SURFACE_MATERIAL_STORAGE_KEY
    ) {
      syncFromExternalChange();
    }
  };
  const onCustomChange = (event: Event) => {
    if (isDispatchingInternalChange) return;
    const customEvent = event as CustomEvent<Partial<XtworkVisualMaterialsSnapshot> | undefined>;
    syncFromExternalChange(customEvent.detail);
  };
  currentWindow.addEventListener("storage", onStorage);
  currentWindow.addEventListener(VISUAL_MATERIALS_CHANGED_EVENT, onCustomChange);
  boundWindow = currentWindow;
  removeWindowListeners = () => {
    currentWindow.removeEventListener("storage", onStorage);
    currentWindow.removeEventListener(VISUAL_MATERIALS_CHANGED_EVENT, onCustomChange);
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  ensureWindowListeners();
  applyVisualMaterialsToDocument(getVisualMaterialsSnapshot());
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && !persistentSyncEnabled && removeWindowListeners !== null) {
      removeWindowListeners();
      removeWindowListeners = null;
      boundWindow = null;
    }
  };
}

export function useXtworkVisualMaterials(): XtworkVisualMaterialsSnapshot {
  return useSyncExternalStore(subscribe, getVisualMaterialsSnapshot, getServerSnapshot);
}
