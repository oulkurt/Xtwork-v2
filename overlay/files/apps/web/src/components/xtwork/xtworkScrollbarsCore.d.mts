export interface ThumbMetrics {
  readonly needed: boolean;
  readonly targetLength: number;
  readonly offset: number;
  readonly maxScroll: number;
  readonly maxTravel: number;
}

export interface StickyHorizontalGeometry {
  readonly sticky: boolean;
  readonly top: number;
}

export interface WordBoundarySnippet {
  readonly before: string;
  readonly match: string;
  readonly after: string;
}

export function computeThumbMetrics(input: {
  readonly clientSize: number;
  readonly scrollSize: number;
  readonly scrollPos: number;
  readonly trackLength: number;
}): ThumbMetrics;

export function smoothThumbLength(
  currentLength: number,
  targetLength: number,
  dtSeconds: number,
  reducedMotion: boolean,
): number;

export function computeLandmarkWidth(distancePx: number): number;

export function resolveActiveLandmarkIndex(
  landmarks: ReadonlyArray<{ readonly position: number }>,
  readingLinePos: number,
): number;

export function computeStickyHorizontalGeometry(input: {
  readonly elRect: { readonly top: number; readonly bottom: number; readonly height: number };
  readonly visibleTop: number;
  readonly visibleBottom: number;
  readonly trackHeight?: number;
  readonly insetEdge?: number;
}): StickyHorizontalGeometry;

export function extractWordBoundarySnippet(
  text: string,
  matchStart: number,
  matchEnd: number,
  beforeMax?: number,
  afterMax?: number,
): WordBoundarySnippet;

export function measureScrollbarMode(doc?: Document): "classic" | "overlay";

export function smoothScrollElementTo(
  el: HTMLElement,
  axis: "x" | "y",
  target: number,
  durationMs: number,
  onCancelRef?: { cancel: (() => void) | null },
  onComplete?: () => void,
): () => void;

export function registerScrollProvider(el: Element | null, provider: unknown): () => void;
export function unregisterScrollProvider(el: Element | null): void;
export function notifyScrollProviderUpdated(el: Element | null): void;

export function installXtworkScrollbars(
  doc?: Document,
  options?: { readonly forceMode?: "classic" | "overlay" },
): () => void;
