import {
  computeLandmarkWidth,
  computeStickyHorizontalGeometry,
  computeThumbMetrics,
  extractWordBoundarySnippet,
  installXtworkScrollbars as installCore,
  measureScrollbarMode,
  notifyScrollProviderUpdated,
  registerScrollProvider as registerCore,
  resolveActiveLandmarkIndex,
  smoothScrollElementTo,
  smoothThumbLength,
  unregisterScrollProvider,
} from "./xtworkScrollbarsCore.mjs";

export interface ScrollSearchTickSnippet {
  readonly before: string;
  readonly match: string;
  readonly after: string;
}

export interface ScrollSearchTick {
  readonly id: string;
  readonly ratio: number;
  readonly active: boolean;
  readonly matchIndex?: number;
  readonly before?: string;
  readonly match?: string;
  readonly after?: string;
  readonly getSnippet?: () => ScrollSearchTickSnippet | null;
  readonly targetTop?: number;
}

export interface ScrollLandmarkItem {
  readonly id: string;
  readonly ratio: number;
  readonly position: number;
  readonly primary: string;
  readonly secondary?: string;
  readonly targetTop?: number;
}

export interface ScrollVirtualMetrics {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
}

export interface ScrollAreaProvider {
  readonly getSearchTicks?: () => readonly ScrollSearchTick[];
  readonly onSelectSearchTick?: (tick: ScrollSearchTick, index: number) => void;
  readonly getLandmarks?: () => readonly ScrollLandmarkItem[];
  readonly onSelectLandmark?: (landmark: ScrollLandmarkItem, index: number) => void;
  readonly getGroupLabel?: (
    scrollTop: number,
    clientHeight: number,
    scrollHeight: number,
    sampleContentY: number,
  ) => string | null;
  readonly getBottomInset?: () => number;
  readonly getVirtualMetrics?: () => ScrollVirtualMetrics | null;
  readonly scrollToOffset?: (axis: "x" | "y", offset: number, durationMs: number) => void;
}

export type ScrollbarMode = "classic" | "overlay";

export function installXtworkScrollbars(
  doc: Document = document,
  options?: { forceMode?: ScrollbarMode },
): () => void {
  return installCore(doc, options);
}

export function registerScrollProvider(
  element: HTMLElement | null,
  provider: ScrollAreaProvider,
): () => void {
  return registerCore(element, provider);
}

export {
  computeLandmarkWidth,
  computeStickyHorizontalGeometry,
  computeThumbMetrics,
  extractWordBoundarySnippet,
  measureScrollbarMode,
  notifyScrollProviderUpdated,
  resolveActiveLandmarkIndex,
  smoothScrollElementTo,
  smoothThumbLength,
  unregisterScrollProvider,
};
