import { extractWordBoundarySnippet } from "./xtworkScrollbars";

export interface LegendListMetricsLike {
  readonly scroll?: number;
  readonly contentLength?: number;
  readonly scrollLength?: number;
  readonly start?: number;
  readonly positionAtIndex?: (index: number) => number;
  readonly sizeAtIndex?: (index: number) => number;
  readonly positions?: ReadonlyMap<number, number> | Record<number, number>;
  readonly sizes?:
    | ReadonlyMap<string, number>
    | ReadonlyMap<number, number>
    | Record<number, number>;
}

function readIndexedNumber(
  source:
    | ReadonlyMap<string, number>
    | ReadonlyMap<number, number>
    | Record<number, number>
    | undefined,
  index: number,
): number | null {
  if (!source) return null;
  if (typeof (source as ReadonlyMap<number, number>).get === "function") {
    const map = source as ReadonlyMap<number | string, number>;
    const val = map.get(index) ?? map.get(String(index));
    return typeof val === "number" && Number.isFinite(val) ? val : null;
  }
  const val = (source as Record<number, number>)[index];
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

function readRowPosition(
  state: LegendListMetricsLike | null | undefined,
  rowIndex: number,
): number | null {
  if (!state) return null;
  if (typeof state.positionAtIndex === "function") {
    const pos = state.positionAtIndex(rowIndex);
    if (typeof pos === "number" && Number.isFinite(pos) && pos >= 0) return pos;
  }
  return readIndexedNumber(state.positions, rowIndex);
}

function readRowSize(
  state: LegendListMetricsLike | null | undefined,
  rowIndex: number,
  rowCount: number,
  totalHeight: number,
): number | null {
  if (!state) return null;
  if (typeof state.sizeAtIndex === "function") {
    const size = state.sizeAtIndex(rowIndex);
    if (typeof size === "number" && Number.isFinite(size) && size > 0) return size;
  }
  const mapped = readIndexedNumber(state.sizes, rowIndex);
  if (mapped !== null && mapped > 0) return mapped;
  const pos = readRowPosition(state, rowIndex);
  if (pos !== null) {
    if (rowIndex + 1 < rowCount) {
      const nextPos = readRowPosition(state, rowIndex + 1);
      if (nextPos !== null && nextPos > pos) return nextPos - pos;
    } else if (totalHeight > pos) {
      return totalHeight - pos;
    }
  }
  return null;
}

export function resolveVirtualizedTotalHeight(
  state: LegendListMetricsLike | null | undefined,
  fallbackTotalHeight = 1,
): number {
  const contentLen =
    typeof state?.contentLength === "number" && Number.isFinite(state.contentLength)
      ? state.contentLength
      : 0;
  return Math.max(1, contentLen, fallbackTotalHeight);
}

export function resolveVirtualizedRowTop(
  state: LegendListMetricsLike | null | undefined,
  rowIndex: number,
  rowCount: number,
  fallbackTotalHeight = 1,
): number {
  const safeCount = Math.max(1, rowCount);
  const pos = readRowPosition(state, rowIndex);
  if (pos !== null) return Math.max(0, pos);
  const total = resolveVirtualizedTotalHeight(state, fallbackTotalHeight);
  return (Math.max(0, rowIndex) / safeCount) * total;
}

export function resolveVirtualizedRowRatio(
  state: LegendListMetricsLike | null | undefined,
  rowIndex: number,
  rowCount: number,
  subRatio = 0,
  fallbackTotalHeight = 1,
): number {
  const safeCount = Math.max(1, rowCount);
  const total = resolveVirtualizedTotalHeight(state, Math.max(fallbackTotalHeight, safeCount * 90));
  const pos = readRowPosition(state, rowIndex);
  const size = readRowSize(state, rowIndex, safeCount, total) ?? total / safeCount;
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
  fallbackTotalHeight = 1,
): string | null {
  if (rows.length === 0) return null;
  const targetY = Math.max(0, sampleContentY ?? state?.scroll ?? 0);
  const total = resolveVirtualizedTotalHeight(state, Math.max(fallbackTotalHeight, rows.length * 40));
  const approxIdx = Math.min(
    rows.length - 1,
    Math.max(0, Math.floor((targetY / total) * rows.length)),
  );
  let anchorIdx = approxIdx;
  if (typeof state?.positionAtIndex === "function" || state?.positions) {
    let matched = false;
    for (let i = 0; i < rows.length; i += 1) {
      const pos = readRowPosition(state, i);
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
