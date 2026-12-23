import {
  extractWordBoundarySnippet,
  type ScrollSearchTick,
  type ScrollSearchTickSnippet,
} from "./xtworkScrollbars";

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

export interface TimelineSearchMatchEntryLike {
  readonly entryId: string;
  readonly startIndex: number;
  readonly count: number;
  readonly documentIndex?: number;
}

export function buildTimelineSearchTicks<T extends TimelineSearchMatchEntryLike>(input: {
  readonly entries: ReadonlyArray<T>;
  readonly fallbackNavigation?: ReadonlyArray<T>;
  readonly documentCount: number;
  readonly rowIndexById: ReadonlyMap<string, number>;
  readonly rowCount: number;
  readonly listState: LegendListMetricsLike | null | undefined;
  readonly totalHeight: number;
  readonly trackHeight?: number;
  readonly activeIndex: number;
  readonly resolveSnippet: (
    entry: T,
    occurrence: number,
    matchIndex: number,
  ) => ScrollSearchTickSnippet | null;
}): readonly ScrollSearchTick[] {
  const rawSource =
    input.entries.length > 0 ? input.entries : (input.fallbackNavigation ?? []);
  if (rawSource.length === 0) return [];
  const orderedEntries = [...rawSource].sort((left, right) => {
    if (left.startIndex !== right.startIndex) return left.startIndex - right.startIndex;
    return (left.documentIndex ?? 0) - (right.documentIndex ?? 0);
  });

  const totalMatches = orderedEntries.reduce(
    (max, entry) => Math.max(max, entry.startIndex + entry.count),
    0,
  );
  const totalDocs = Math.max(1, input.documentCount, input.rowCount, orderedEntries.length);

  const loadedMeta = orderedEntries.map((entry, idx) => {
    const rowIdx = input.rowIndexById.get(entry.entryId);
    const docIdx =
      typeof entry.documentIndex === "number"
        ? entry.documentIndex
        : rowIdx !== undefined
          ? rowIdx
          : Math.floor(((entry.startIndex + 0.5) / Math.max(1, totalMatches)) * totalDocs);
    return { entry, idx, rowIdx, docIdx };
  });

  let firstLoadedMeta: (typeof loadedMeta)[number] | null = null;
  let lastLoadedMeta: (typeof loadedMeta)[number] | null = null;
  let hasUnloaded = false;
  for (const meta of loadedMeta) {
    if (meta.rowIdx !== undefined) {
      if (firstLoadedMeta === null) firstLoadedMeta = meta;
      lastLoadedMeta = meta;
    } else {
      hasUnloaded = true;
    }
  }

  const hasUnloadedBefore =
    hasUnloaded &&
    firstLoadedMeta !== null &&
    loadedMeta.some((meta) => meta.rowIdx === undefined && meta.docIdx < firstLoadedMeta!.docIdx);
  const hasUnloadedAfter =
    hasUnloaded &&
    lastLoadedMeta !== null &&
    loadedMeta.some((meta) => meta.rowIdx === undefined && meta.docIdx > lastLoadedMeta!.docIdx);

  const bandStart =
    hasUnloadedBefore && firstLoadedMeta !== null
      ? Math.min(0.85, Math.max(0.05, firstLoadedMeta.docIdx / totalDocs))
      : 0;
  const bandEnd =
    hasUnloadedAfter && lastLoadedMeta !== null
      ? Math.max(bandStart + 0.1, Math.min(0.95, (lastLoadedMeta.docIdx + 1) / totalDocs))
      : 1;

  const loadedAnchorRatio = (rowIdx: number, subRatio: number) => {
    const localRatio = resolveVirtualizedRowRatio(
      input.listState,
      rowIdx,
      input.rowCount,
      subRatio,
      input.totalHeight,
    );
    return bandStart + (bandEnd - bandStart) * localRatio;
  };

  const resolveEntryRatio = (metaIndex: number, subRatio: number): number => {
    const meta = loadedMeta[metaIndex]!;
    if (meta.rowIdx !== undefined) {
      return loadedAnchorRatio(meta.rowIdx, subRatio);
    }
    if (firstLoadedMeta === null || lastLoadedMeta === null) {
      return Math.max(0, Math.min(1, (meta.docIdx + subRatio) / totalDocs));
    }
    if (meta.docIdx < firstLoadedMeta.docIdx) {
      const span = Math.max(1, firstLoadedMeta.docIdx);
      return Math.max(0, Math.min(bandStart, ((meta.docIdx + subRatio) / span) * bandStart));
    }
    if (meta.docIdx > lastLoadedMeta.docIdx) {
      const span = Math.max(1, totalDocs - lastLoadedMeta.docIdx);
      const frac = Math.max(0, Math.min(1, (meta.docIdx - lastLoadedMeta.docIdx + subRatio) / span));
      return bandEnd + (1 - bandEnd) * frac;
    }
    let prevLoaded: (typeof loadedMeta)[number] | null = null;
    for (let i = metaIndex - 1; i >= 0; i -= 1) {
      if (loadedMeta[i]!.rowIdx !== undefined) {
        prevLoaded = loadedMeta[i]!;
        break;
      }
    }
    let nextLoaded: (typeof loadedMeta)[number] | null = null;
    for (let i = metaIndex + 1; i < loadedMeta.length; i += 1) {
      if (loadedMeta[i]!.rowIdx !== undefined) {
        nextLoaded = loadedMeta[i]!;
        break;
      }
    }
    if (prevLoaded && nextLoaded && prevLoaded.rowIdx !== undefined && nextLoaded.rowIdx !== undefined) {
      const prevR = loadedAnchorRatio(prevLoaded.rowIdx, 1);
      const nextR = loadedAnchorRatio(nextLoaded.rowIdx, 0);
      const docSpan = Math.max(1, nextLoaded.docIdx - prevLoaded.docIdx);
      const t = Math.max(0, Math.min(1, (meta.docIdx - prevLoaded.docIdx + subRatio) / docSpan));
      return prevR + (nextR - prevR) * t;
    }
    return Math.max(0, Math.min(1, (meta.docIdx + subRatio) / totalDocs));
  };

  const trackPx = Math.max(1, Math.round(input.trackHeight ?? 400));
  const bucketResolution = Math.max(1, Math.floor(trackPx / 2));
  const ticks: ScrollSearchTick[] = [];
  const bucketToTickIndex = new Map<number, number>();

  for (let metaIndex = 0; metaIndex < loadedMeta.length; metaIndex += 1) {
    const { entry } = loadedMeta[metaIndex]!;
    for (let occ = 0; occ < entry.count; occ += 1) {
      const matchIndex = entry.startIndex + occ;
      const isActive = matchIndex === input.activeIndex;
      const subRatio = entry.count > 1 ? (occ + 0.5) / entry.count : 0.5;
      const ratio = resolveEntryRatio(metaIndex, subRatio);
      const bucket = Math.round(ratio * bucketResolution);
      const existingIdx = bucketToTickIndex.get(bucket);
      if (existingIdx === undefined) {
        bucketToTickIndex.set(bucket, ticks.length);
        ticks.push({
          id: `${entry.entryId}:${occ}:${matchIndex}`,
          ratio,
          active: isActive,
          matchIndex,
          getSnippet: () => input.resolveSnippet(entry, occ, matchIndex),
        });
      } else if (isActive) {
        ticks[existingIdx] = {
          id: `${entry.entryId}:${occ}:${matchIndex}`,
          ratio,
          active: true,
          matchIndex,
          getSnippet: () => input.resolveSnippet(entry, occ, matchIndex),
        };
      }
    }
  }
  return ticks;
}
