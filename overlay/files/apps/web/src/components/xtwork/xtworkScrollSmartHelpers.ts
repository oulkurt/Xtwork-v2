import { extractWordBoundarySnippet } from "./xtworkScrollbars";

export interface LegendListMetricsLike {
  readonly scroll?: number;
  readonly scrollLength?: number;
  readonly start?: number;
  readonly positions?: ReadonlyMap<number, number> | Record<number, number>;
  readonly sizes?: ReadonlyMap<number, number> | Record<number, number>;
}

function readIndexedNumber(
  source: ReadonlyMap<number, number> | Record<number, number> | undefined,
  index: number,
): number | null {
  if (!source) return null;
  if (typeof (source as ReadonlyMap<number, number>).get === "function") {
    const val = (source as ReadonlyMap<number, number>).get(index);
    return typeof val === "number" && Number.isFinite(val) ? val : null;
  }
  const val = (source as Record<number, number>)[index];
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

export function resolveVirtualizedRowTop(
  state: LegendListMetricsLike | null | undefined,
  rowIndex: number,
  rowCount: number,
  fallbackTotalHeight = 1,
): number {
  const safeCount = Math.max(1, rowCount);
  const pos = readIndexedNumber(state?.positions, rowIndex);
  if (pos !== null) return Math.max(0, pos);
  const total = Math.max(1, state?.scrollLength ?? fallbackTotalHeight);
  return (Math.max(0, rowIndex) / safeCount) * total;
}

export function resolveVirtualizedRowRatio(
  state: LegendListMetricsLike | null | undefined,
  rowIndex: number,
  rowCount: number,
  subRatio = 0,
): number {
  const safeCount = Math.max(1, rowCount);
  const total = Math.max(1, state?.scrollLength ?? safeCount * 90);
  const pos = readIndexedNumber(state?.positions, rowIndex);
  const size = readIndexedNumber(state?.sizes, rowIndex) ?? total / safeCount;
  if (pos !== null) {
    return Math.max(0, Math.min(1, (pos + size * subRatio) / total));
  }
  return Math.max(0, Math.min(1, (rowIndex + subRatio) / safeCount));
}

export function revealRangeHorizontally(range: Range, boundary: HTMLElement | null): void {
  const startNode = range.startContainer;
  let cur: HTMLElement | null =
    startNode instanceof HTMLElement ? startNode : startNode.parentElement;
  while (cur && cur !== boundary && cur !== document.body) {
    const style = window.getComputedStyle(cur);
    const ox = style.overflowX;
    if (
      (ox === "auto" || ox === "scroll" || ox === "overlay") &&
      cur.scrollWidth > cur.clientWidth + 1
    ) {
      const rect = range.getBoundingClientRect();
      const vp = cur.getBoundingClientRect();
      if (rect.width > 0 || rect.height > 0) {
        if (rect.left < vp.left + 8) {
          cur.scrollLeft += rect.left - vp.left - 16;
        } else if (rect.right > vp.right - 8) {
          cur.scrollLeft += rect.right - vp.right + 16;
        }
      }
    }
    cur = cur.parentElement;
  }
}

export function findTextOccurrenceSnippet(
  text: string,
  query: string,
  occurrence: number,
): { before: string; match: string; after: string } {
  const trimmed = query.trim();
  if (!trimmed || !text) {
    return { before: "", match: trimmed, after: "" };
  }
  const lowerText = text.toLocaleLowerCase();
  const lowerQuery = trimmed.toLocaleLowerCase();
  let fromIndex = 0;
  let foundIndex = -1;
  for (let i = 0; i <= occurrence; i += 1) {
    const idx = lowerText.indexOf(lowerQuery, fromIndex);
    if (idx === -1) break;
    foundIndex = idx;
    fromIndex = idx + Math.max(1, lowerQuery.length);
  }
  if (foundIndex === -1) {
    return extractWordBoundarySnippet(text, 0, Math.min(text.length, trimmed.length), 30, 44);
  }
  return extractWordBoundarySnippet(text, foundIndex, foundIndex + trimmed.length, 30, 44);
}

export function resolveVirtualizedGroupLabel<T>(
  rows: ReadonlyArray<T>,
  state: LegendListMetricsLike | null | undefined,
  getGroupName: (row: T, index: number) => string | null,
  sampleContentY?: number,
): string | null {
  if (rows.length === 0) return null;
  const targetY = Math.max(0, sampleContentY ?? state?.scroll ?? 0);
  const total = Math.max(1, state?.scrollLength ?? rows.length * 40);
  const approxIdx = Math.min(
    rows.length - 1,
    Math.max(0, Math.floor((targetY / total) * rows.length)),
  );
  let anchorIdx = approxIdx;
  if (state?.positions) {
    let matched = false;
    for (let i = 0; i < rows.length; i += 1) {
      const pos = readIndexedNumber(state.positions, i);
      if (pos === null) continue;
      if (pos <= targetY) {
        anchorIdx = i;
        matched = true;
      } else if (matched) {
        break;
      }
    }
  }
  for (let i = Math.min(rows.length - 1, anchorIdx); i >= 0; i -= 1) {
    const label = getGroupName(rows[i]!, i);
    if (label) return label;
  }
  for (let i = 0; i < rows.length; i += 1) {
    const label = getGroupName(rows[i]!, i);
    if (label) return label;
  }
  return null;
}
