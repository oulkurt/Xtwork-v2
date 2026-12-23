import { describe, expect, it } from "vite-plus/test";
import {
  computeLandmarkWidth,
  computeStickyHorizontalGeometry,
  computeThumbMetrics,
  extractWordBoundarySnippet,
  resolveActiveLandmarkIndex,
  smoothThumbLength,
} from "./xtworkScrollbars";
import {
  findTextOccurrenceSnippet,
  resolveVirtualizedGroupLabel,
  resolveVirtualizedRowRatio,
  resolveVirtualizedRowTop,
} from "./xtworkScrollSmartHelpers";
import { withBundledPluginScrollbars } from "../plugins/PluginViewFrame";

describe("xtworkScrollbars core calculations", () => {
  it("clamps thumb length between 32px and 40% and prevents negative travel on short tracks", () => {
    const longDoc = computeThumbMetrics({
      clientSize: 500,
      scrollSize: 50000,
      scrollPos: 25000,
      trackLength: 400,
    });
    expect(longDoc.needed).toBe(true);
    expect(longDoc.targetLength).toBe(32);
    expect(longDoc.maxTravel).toBe(368);

    const shortOverflow = computeThumbMetrics({
      clientSize: 400,
      scrollSize: 480,
      scrollPos: 40,
      trackLength: 300,
    });
    expect(shortOverflow.needed).toBe(true);
    expect(shortOverflow.targetLength).toBeCloseTo(120, 4);
    expect(shortOverflow.offset).toBeCloseTo(90, 4);

    const tinyTrack = computeThumbMetrics({
      clientSize: 40,
      scrollSize: 400,
      scrollPos: 200,
      trackLength: 20,
    });
    expect(tinyTrack.needed).toBe(true);
    expect(tinyTrack.targetLength).toBe(20);
    expect(tinyTrack.maxTravel).toBe(0);
    expect(tinyTrack.offset).toBe(0);

    const noOverflow = computeThumbMetrics({
      clientSize: 400,
      scrollSize: 400,
      scrollPos: 0,
      trackLength: 394,
    });
    expect(noOverflow.needed).toBe(false);
  });

  it("smooths thumb length exponentially with 1 - exp(-14 * dt) and snaps under reduced motion", () => {
    const dt = 0.016;
    const expected = 40 + (120 - 40) * (1 - Math.exp(-14 * dt));
    expect(smoothThumbLength(40, 120, dt, false)).toBeCloseTo(expected, 5);
    expect(smoothThumbLength(40, 120, dt, true)).toBe(120);
    expect(smoothThumbLength(119.9, 120, dt, false)).toBe(120);
  });

  it("computes landmark proximity width using 6 + 20 * max(0, 1 - d/100)^1.6", () => {
    expect(computeLandmarkWidth(0)).toBeCloseTo(26, 5);
    expect(computeLandmarkWidth(50)).toBeCloseTo(6 + 20 * Math.pow(0.5, 1.6), 5);
    expect(computeLandmarkWidth(100)).toBeCloseTo(6, 5);
    expect(computeLandmarkWidth(180)).toBeCloseTo(6, 5);
  });

  it("activates the landmark matching the 30% reading line", () => {
    const landmarks = [
      { position: 0 },
      { position: 420 },
      { position: 980 },
      { position: 1600 },
    ];
    expect(resolveActiveLandmarkIndex(landmarks, 100)).toBe(0);
    expect(resolveActiveLandmarkIndex(landmarks, 420)).toBe(1);
    expect(resolveActiveLandmarkIndex(landmarks, 979)).toBe(1);
    expect(resolveActiveLandmarkIndex(landmarks, 1100)).toBe(2);
    expect(resolveActiveLandmarkIndex(landmarks, 2000)).toBe(3);
  });

  it("pins sticky horizontal scrollbar 2px above visible bottom and unpins when table bottom is visible", () => {
    const pinned = computeStickyHorizontalGeometry({
      elRect: { top: 120, bottom: 1204, height: 1084 },
      visibleTop: 0,
      visibleBottom: 669,
      trackHeight: 8,
      insetEdge: 3,
    });
    expect(pinned.sticky).toBe(true);
    expect(pinned.top).toBe(669 - 2 - 8);

    const unpinned = computeStickyHorizontalGeometry({
      elRect: { top: 120, bottom: 600, height: 480 },
      visibleTop: 0,
      visibleBottom: 669,
      trackHeight: 8,
      insetEdge: 3,
    });
    expect(unpinned.sticky).toBe(false);
    expect(unpinned.top).toBe(600 - 3 - 8);
  });

  it("extracts word-boundary search context up to 30 chars before and 44 chars after", () => {
    const sample =
      "This is a very long introductory paragraph before the target phrase 海棠花开 in the middle of a wide table cell with trailing explanatory notes.";
    const idx = sample.indexOf("海棠");
    const snippet = extractWordBoundarySnippet(sample, idx, idx + 2, 30, 44);
    expect(snippet.match).toBe("海棠");
    expect(snippet.before.length).toBeLessThanOrEqual(31);
    expect(snippet.after.length).toBeLessThanOrEqual(45);
    expect(snippet.before).toBe("…before the target phrase ");
    expect(snippet.after.endsWith("…")).toBe(true);
    expect(snippet.after).not.toContain("notes.");
  });

  it("samples virtualized group labels at thumb center content coordinate and resolves row positions", () => {
    const rows = [
      { kind: "label", label: "甲" },
      { kind: "label", label: "乙" },
      { kind: "label", label: "丙" },
      { kind: "label", label: "丁" },
    ];
    const offsets = [0, 250, 500, 750];
    const state = {
      scroll: 412.5,
      contentLength: 1000,
      scrollLength: 200,
      positionAtIndex: (i: number) => offsets[i] ?? 0,
      sizeAtIndex: () => 250,
    };
    expect(
      resolveVirtualizedGroupLabel(rows, state, (row) => row.label, 514.9),
    ).toBe("丙");
    expect(resolveVirtualizedRowTop(state, 2, rows.length, 1000)).toBe(500);
    expect(resolveVirtualizedRowRatio(state, 2, rows.length, 0, 1000)).toBeCloseTo(0.5, 4);

    const mixedOffsets = [0, 150, 1920, 2120, 2320, 2520, 2950];
    const mixedSizes = [150, 1770, 200, 200, 200, 430, 315];
    const mixedState = {
      scroll: 550,
      contentLength: 3265,
      scrollLength: 602,
      positionAtIndex: (i: number) => mixedOffsets[i] ?? 0,
      sizeAtIndex: (i: number) => mixedSizes[i] ?? 100,
    };
    const landmarks = mixedOffsets.map((_, i) => ({
      position: resolveVirtualizedRowTop(mixedState, i, mixedOffsets.length, 3265),
      ratio: resolveVirtualizedRowRatio(mixedState, i, mixedOffsets.length, 0, 3265),
    }));
    expect(landmarks[1]!.ratio).toBeCloseTo(150 / 3265, 4);
    expect(landmarks[2]!.ratio).toBeCloseTo(1920 / 3265, 4);
    expect(landmarks[2]!.ratio - landmarks[1]!.ratio).toBeGreaterThan(0.5);
    expect(resolveActiveLandmarkIndex(landmarks, 550 + 602 * 0.3)).toBe(1);

    const occ = findTextOccurrenceSnippet("第一处海棠在前面，第二处海棠在很宽的表格右侧列里", "海棠", 1);
    expect(occ.match).toBe("海棠");
    expect(occ.before).toContain("第二处");
  });

  it("injects single-source scrollbars only into bundled todo, calendar, and obsidian plugin srcDoc", () => {
    const sample = "<!doctype html><html><style>body{}</style><body><div>hi</div></body></html>";
    for (const id of ["todo", "calendar", "obsidian"]) {
      const out = withBundledPluginScrollbars(sample, id);
      expect(out).toContain('id="xtwork-scrollbars-css"');
      expect(out).toContain('id="xtwork-scrollbars-js"');
      expect(out).toContain("installXtworkScrollbars(document)");
      expect(out).not.toMatch(/<\/script[\s\S]*<\/script>[\s\S]*<\/script>/i);
    }
    expect(withBundledPluginScrollbars(sample, "third-party")).toBe(sample);
  });
});
