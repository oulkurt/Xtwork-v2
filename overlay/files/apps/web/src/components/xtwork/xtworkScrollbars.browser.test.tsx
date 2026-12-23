import "~/index.css";
import "./xtworkScrollbars.css";
import { afterEach, expect, it } from "vite-plus/test";
import { useRef, useState } from "react";
import { render } from "../../../test/render";
import { closeThreadFind, openThreadFind, setThreadFindQuery } from "../chat/threadFindStore";
import { useThreadFind } from "../chat/useThreadFind";
import { useThreadFindNavigation } from "../chat/useThreadFindNavigation";
import { ScrollArea } from "../ui/scroll-area";
import {
  installXtworkScrollbars,
  measureScrollbarMode,
  registerScrollProvider,
} from "./xtworkScrollbars";
import {
  resolveVirtualizedRowRatio,
  resolveVirtualizedRowTop,
  revealRangeHorizontally,
} from "./xtworkScrollSmartHelpers";

let disposeScrollbars: (() => void) | null = null;

afterEach(() => {
  closeThreadFind();
  disposeScrollbars?.();
  disposeScrollbars = null;
});

function waitFrames(count = 4): Promise<void> {
  return new Promise((resolve) => {
    let remaining = count;
    const tick = () => {
      remaining -= 1;
      if (remaining <= 0) resolve();
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

it("preserves right-edge button clicks, samples group pill at thumb center, handles dynamic growth, and stops idle frames", async () => {
  let edgeClicks = 0;

  await using screen = await render(
    <div style={{ padding: 24, display: "flex", gap: 24 }}>
      <div
        id="long-box"
        tabIndex={0}
        style={{ position: "relative", width: 270, height: 200, overflow: "auto" }}
      >
        <button
          id="edge-btn"
          type="button"
          onClick={() => {
            edgeClicks += 1;
          }}
          style={{ position: "absolute", right: 0, top: 90, width: 26, height: 36 }}
        >
          边
        </button>
        <div data-xtwork-scroll-group="甲" style={{ height: 250 }}>甲</div>
        <div data-xtwork-scroll-group="乙" style={{ height: 250 }}>乙</div>
        <div data-xtwork-scroll-group="丙" style={{ height: 250 }}>丙</div>
        <div data-xtwork-scroll-group="丁" style={{ height: 250 }}>丁</div>
      </div>

      <div id="dyn-box" style={{ width: 270, height: 200, overflow: "auto" }}>
        <div id="dyn-text">短文</div>
      </div>

      <textarea id="edit-box" style={{ width: 270, height: 200, overflow: "auto" }} />

      <div
        id="native-box"
        data-xtwork-scroll="native"
        style={{ width: 270, height: 200, overflow: "auto" }}
      >
        <div style={{ height: 600 }}>原生</div>
      </div>
    </div>,
    { router: false },
  );

  disposeScrollbars = installXtworkScrollbars(document, { forceMode: "classic" });
  await waitFrames(8);

  const longBox = screen.container.querySelector<HTMLElement>("#long-box")!;
  const edgeBtn = screen.container.querySelector<HTMLButtonElement>("#edge-btn")!;
  const rect = longBox.getBoundingClientRect();

  const hitAt4px = document.elementFromPoint(rect.right - 4, rect.top + 107);
  expect(hitAt4px).toBe(edgeBtn);
  edgeBtn.dispatchEvent(
    new PointerEvent("pointerdown", {
      button: 0,
      buttons: 1,
      bubbles: true,
      cancelable: true,
      pointerId: 11,
      clientX: rect.right - 4,
      clientY: rect.top + 107,
      pointerType: "mouse",
    }),
  );
  edgeBtn.click();
  expect(edgeClicks).toBe(1);

  const dragStartTarget = document.elementFromPoint(rect.right - 6, rect.top + 22)!;
  dragStartTarget.dispatchEvent(
    new PointerEvent("pointerdown", {
      button: 0,
      buttons: 1,
      bubbles: true,
      cancelable: true,
      pointerId: 12,
      clientX: rect.right - 6,
      clientY: rect.top + 22,
      pointerType: "mouse",
    }),
  );
  window.dispatchEvent(
    new PointerEvent("pointermove", {
      button: 0,
      buttons: 1,
      bubbles: true,
      pointerId: 12,
      clientX: rect.right - 6,
      clientY: rect.top + 102,
      pointerType: "mouse",
    }),
  );
  await waitFrames(3);

  const pill = document.querySelector<HTMLElement>(".xtwork-sb-pill")!;
  expect(pill.getAttribute("data-open")).toBe("true");
  expect(longBox.scrollTop).toBeGreaterThan(380);
  expect(pill.textContent).toBe("丙");

  window.dispatchEvent(
    new PointerEvent("pointerup", {
      button: 0,
      buttons: 0,
      bubbles: true,
      pointerId: 12,
      clientX: rect.right - 6,
      clientY: rect.top + 102,
      pointerType: "mouse",
    }),
  );
  await waitFrames(3);
  expect(pill.getAttribute("data-open")).toBe("false");

  const dynBox = screen.container.querySelector<HTMLElement>("#dyn-box")!;
  const dynText = screen.container.querySelector<HTMLElement>("#dyn-text")!;
  dynText.firstChild!.nodeValue = "长文\n".repeat(120);
  dynText.style.whiteSpace = "pre-line";

  const editBox = screen.container.querySelector<HTMLTextAreaElement>("#edit-box")!;
  editBox.value = "输入行\n".repeat(80);
  editBox.dispatchEvent(new Event("input", { bubbles: true }));
  await waitFrames(12);

  expect(dynBox.getAttribute("data-xtwork-scroll")).toBe("managed");
  expect(dynBox.offsetWidth - dynBox.clientWidth).toBe(0);
  expect(editBox.getAttribute("data-xtwork-scroll")).toBe("managed");
  expect(editBox.offsetWidth - editBox.clientWidth).toBe(0);

  const nativeBox = screen.container.querySelector<HTMLElement>("#native-box")!;
  expect(nativeBox.getAttribute("data-xtwork-scroll")).toBe("native");
  expect(["classic", "overlay"]).toContain(measureScrollbarMode(document));

  await waitFrames(15);
  let idleFrames = 0;
  const origRaf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    idleFrames += 1;
    return origRaf(cb);
  }) as typeof window.requestAnimationFrame;
  await new Promise((r) => setTimeout(r, 120));
  window.requestAnimationFrame = origRaf;
  expect(idleFrames).toBe(0);
});

it("pins sticky horizontal bar above bottom inset, syncs search ticks, reveals horizontal matches, and supports landmarks", async () => {
  let selectedTick = -1;
  let selectedLandmark = -1;

  await using screen = await render(
    <div
      id="vert-scroller"
      data-xtwork-bottom-inset="100"
      style={{ width: 520, height: 420, overflowY: "auto", position: "relative" }}
    >
      <div style={{ height: 120 }}>顶部对话轮次</div>
      <ScrollArea id="wide-area" style={{ width: 480 }}>
        <table style={{ width: 1480, borderCollapse: "collapse" }}>
          <tbody>
            {Array.from({ length: 24 }, (_, row) => (
              <tr key={row} style={{ height: 34 }}>
                <td style={{ width: 1180 }}>单元格 {row}</td>
                <td id={row === 3 ? "target-cell" : undefined} style={{ width: 300 }}>
                  {row === 3 ? "右侧表格中的海棠关键词" : "尾列"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollArea>
      <div style={{ height: 320 }}>底部内容</div>
    </div>,
    { router: false },
  );

  disposeScrollbars = installXtworkScrollbars(document, { forceMode: "classic" });
  const vert = screen.container.querySelector<HTMLElement>("#vert-scroller")!;
  const unregister = registerScrollProvider(vert, {
    getSearchTicks: () => [
      {
        id: "m0",
        ratio: 0.35,
        active: true,
        before: "右侧表格中的",
        match: "海棠",
        after: "关键词",
        targetTop: 180,
      },
    ],
    onSelectSearchTick: (_tick, idx) => {
      selectedTick = idx;
    },
    getLandmarks: () => [
      { id: "l0", ratio: 0.1, position: 0, primary: "第一轮问题", secondary: "第一轮回答" },
      { id: "l1", ratio: 0.6, position: 600, primary: "第二轮问题", secondary: "第二轮回答" },
    ],
    onSelectLandmark: (_lm, idx) => {
      selectedLandmark = idx;
    },
  });

  await waitFrames(8);

  const xTracks = Array.from(document.querySelectorAll<HTMLElement>('.xtwork-sb-track[data-axis="x"]'));
  const stickyTrack = xTracks.find((el) => el.getAttribute("data-sticky") === "true");
  expect(stickyTrack).toBeTruthy();
  const vertRect = vert.getBoundingClientRect();
  const stickyRect = stickyTrack!.getBoundingClientRect();
  expect(stickyRect.bottom).toBeLessThanOrEqual(vertRect.bottom - 100);

  const targetCell = screen.container.querySelector<HTMLElement>("#target-cell")!;
  const range = document.createRange();
  range.selectNodeContents(targetCell.firstChild!);
  revealRangeHorizontally(range, vert);
  const wideViewport = screen.container.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
  expect(wideViewport.scrollLeft).toBeGreaterThan(500);

  const tickEl = document.querySelector<HTMLElement>(".xtwork-sb-tick")!;
  const tickRect = tickEl.getBoundingClientRect();
  window.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      clientX: tickRect.left + 4,
      clientY: tickRect.top + 2,
      pointerType: "mouse",
    }),
  );
  await waitFrames(3);
  const card = document.querySelector<HTMLElement>(".xtwork-sb-card")!;
  expect(card.getAttribute("data-open")).toBe("true");
  expect(card.querySelector(".xtwork-sb-mark")?.textContent).toBe("海棠");

  vert.dispatchEvent(
    new PointerEvent("pointerdown", {
      button: 0,
      buttons: 1,
      bubbles: true,
      cancelable: true,
      pointerId: 21,
      clientX: tickRect.left + 4,
      clientY: tickRect.top + 2,
      pointerType: "mouse",
    }),
  );
  expect(selectedTick).toBe(0);

  const lmEl = document.querySelectorAll<HTMLElement>(".xtwork-sb-landmark")[1]!;
  const lmRect = lmEl.getBoundingClientRect();
  vert.dispatchEvent(
    new PointerEvent("pointerdown", {
      button: 0,
      buttons: 1,
      bubbles: true,
      cancelable: true,
      pointerId: 22,
      clientX: lmRect.left + 2,
      clientY: lmRect.top + 1,
      pointerType: "mouse",
    }),
  );
  expect(selectedLandmark).toBe(1);

  unregister();
});

it("keeps useThreadFind timelineProps stable across closed, empty, and open states without render loops", async () => {
  const thread = { environmentId: "env-1" as never, threadId: "thread-1" as never };
  const threadKey = "env-1:thread-1";
  let renderCount = 0;
  let lastTimeline: ReturnType<typeof useThreadFind>["timelineProps"] | null = null;

  function FindProbe({ tick }: { tick: number }) {
    renderCount += 1;
    const find = useThreadFind({ thread, enabled: true });
    lastTimeline = find.timelineProps;
    return (
      <div data-testid="find-probe" data-tick={tick} data-open={String(find.barProps.open)}>
        {find.timelineProps.findNavigation.length}
      </div>
    );
  }

  await using screen = await render(<FindProbe tick={0} />, { router: false });
  await waitFrames(3);
  expect(renderCount).toBeLessThan(6);
  const closedNavRef = lastTimeline!.findNavigation;
  const closedSelectRef = lastTimeline!.onSelectFindMatchIndex;
  expect(closedNavRef).toEqual([]);

  await screen.rerender(<FindProbe tick={1} />);
  await waitFrames(2);
  expect(lastTimeline!.findNavigation).toBe(closedNavRef);
  expect(lastTimeline!.onSelectFindMatchIndex).toBe(closedSelectRef);

  openThreadFind(threadKey);
  setThreadFindQuery(threadKey, "海棠");
  await waitFrames(4);
  expect(renderCount).toBeLessThan(15);
  expect(screen.container.querySelector('[data-testid="find-probe"]')?.getAttribute("data-open")).toBe("true");

  closeThreadFind();
  await waitFrames(3);
  expect(lastTimeline!.findNavigation).toBe(closedNavRef);
  expect(screen.container.querySelector('[data-testid="find-probe"]')?.getAttribute("data-open")).toBe("false");
});

it("lands useThreadFindNavigation tick jumps at 35% band across rapid clicks, cancels on wheel, and tracks non-uniform landmarks via contentLength", async () => {
  const entries = [
    { id: "r0" },
    { id: "r1" },
    { id: "r2" },
    { id: "r3" },
  ];
  let triggerJump: ((idx: number) => void) | null = null;

  function FindNavHarness() {
    const [activeIdx, setActiveIdx] = useState(0);
    const [navId, setNavId] = useState(1);
    const [container, setContainer] = useState<HTMLElement | null>(null);
    const smoothTickJumpRef = useRef(false);
    const listRef = useRef<{
      getScrollableNode: () => HTMLElement | null;
      getState: () => { scroll: number };
      scrollToIndex: (opts: { index: number; viewOffset?: number }) => Promise<void>;
      scrollToOffset: (opts: { offset: number }) => void;
    } | null>(null);

    if (container) {
      listRef.current = {
        getScrollableNode: () => container,
        getState: () => ({ scroll: container.scrollTop }),
        scrollToIndex: async ({ index, viewOffset = 0 }) => {
          const row = container.querySelector<HTMLElement>(`[data-timeline-row-id="r${index}"]`);
          if (row) container.scrollTop = Math.max(0, row.offsetTop - viewOffset);
        },
        scrollToOffset: ({ offset }) => {
          container.scrollTop = Math.max(0, offset);
        },
      };
    }

    triggerJump = (idx: number) => {
      smoothTickJumpRef.current = true;
      setActiveIdx(idx);
      setNavId((n) => n + 1);
    };

    useThreadFindNavigation({
      container,
      query: "海棠",
      match: { entryId: `r${activeIdx}`, runId: null, occurrence: 0 },
      navigationId: navId,
      rowIndex: activeIdx,
      entries,
      listRef: listRef as never,
      contentInsetEndAdjustment: 100,
      listReady: true,
      smoothTickJumpRef,
    });

    return (
      <div
        ref={setContainer}
        id="find-nav-scroll"
        style={{ position: "relative", height: 600, width: 480, overflowY: "auto", marginTop: 52 }}
      >
        <div style={{ height: 320 }}>头部留白</div>
        <div data-timeline-row-id="r0" style={{ height: 640 }}>
          <div style={{ width: 440, overflowX: "auto" }}>
            <div style={{ width: 1400, display: "flex", justifyContent: "flex-end" }}>
              <span id="m0">第一处表格右侧海棠</span>
            </div>
          </div>
        </div>
        <div data-timeline-row-id="r1" style={{ height: 640 }}>
          <span id="m1">第二处海棠</span>
        </div>
        <div data-timeline-row-id="r2" style={{ height: 640 }}>
          <span id="m2">第三处海棠</span>
        </div>
        <div data-timeline-row-id="r3" style={{ height: 840 }}>
          <span id="m3">第四处海棠</span>
        </div>
      </div>
    );
  }

  await using screen = await render(<FindNavHarness />, { router: false });
  const scroller = screen.container.querySelector<HTMLElement>("#find-nav-scroll")!;
  await waitFrames(4);

  triggerJump!(3);
  await new Promise((r) => setTimeout(r, 520));
  const vp = scroller.getBoundingClientRect();
  const targetBandY = vp.top + (vp.height - 100) * 0.35;
  const m3Top = screen.container.querySelector<HTMLElement>("#m3")!.getBoundingClientRect().top;
  expect(Math.abs(m3Top - targetBandY)).toBeLessThan(18);

  triggerJump!(0);
  await new Promise((r) => setTimeout(r, 520));
  const m0Top = screen.container.querySelector<HTMLElement>("#m0")!.getBoundingClientRect().top;
  expect(Math.abs(m0Top - targetBandY)).toBeLessThan(18);
  expect(Math.abs(m0Top - (vp.top + 96))).toBeGreaterThan(40);

  triggerJump!(2);
  await new Promise((r) => setTimeout(r, 40));
  triggerJump!(1);
  await new Promise((r) => setTimeout(r, 520));
  const m1Top = screen.container.querySelector<HTMLElement>("#m1")!.getBoundingClientRect().top;
  expect(Math.abs(m1Top - targetBandY)).toBeLessThan(18);

  triggerJump!(3);
  await new Promise((r) => setTimeout(r, 80));
  scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -40, bubbles: true }));
  const cancelledTop = scroller.scrollTop;
  await new Promise((r) => setTimeout(r, 460));
  expect(Math.abs(scroller.scrollTop - cancelledTop)).toBeLessThan(4);

  disposeScrollbars = installXtworkScrollbars(document, { forceMode: "classic" });
  const mixedOffsets = [0, 150, 1920, 2120, 2320, 2520, 2950];
  const mixedSizes = [150, 1770, 200, 200, 200, 430, 315];
  const mockState = {
    scroll: 550,
    contentLength: 3265,
    scrollLength: 602,
    positionAtIndex: (i: number) => mixedOffsets[i] ?? 0,
    sizeAtIndex: (i: number) => mixedSizes[i] ?? 100,
  };
  const unregister = registerScrollProvider(scroller, {
    getVirtualMetrics: () => ({ scrollTop: 550, scrollHeight: 3265, clientHeight: 602 }),
    getLandmarks: () =>
      mixedOffsets.map((_, i) => ({
        id: `turn-${i}`,
        ratio: resolveVirtualizedRowRatio(mockState, i, mixedOffsets.length, 0, 3265),
        position: resolveVirtualizedRowTop(mockState, i, mixedOffsets.length, 3265),
        primary: `第 ${i + 1} 轮`,
      })),
  });
  await waitFrames(6);

  const lmNodes = Array.from(document.querySelectorAll<HTMLElement>(".xtwork-sb-landmark"));
  expect(lmNodes.length).toBe(7);
  expect(lmNodes[1]!.getAttribute("data-active")).toBe("true");
  expect(lmNodes[6]!.getAttribute("data-active")).toBe("false");
  const top1 = parseFloat(lmNodes[1]!.style.top);
  const top2 = parseFloat(lmNodes[2]!.style.top);
  const top3 = parseFloat(lmNodes[3]!.style.top);
  expect(top2 - top1).toBeGreaterThan((top3 - top2) * 3);
  unregister();
});

it("renders all 21 ordered search ticks, computes hover snippet lazily, and selects exact global matchIndex", async () => {
  await using screen = await render(
    <div id="long-find-host" style={{ width: 420, height: 320, overflowY: "auto" }}>
      <div style={{ height: 4200 }} />
    </div>,
    { router: false },
  );
  const scroller = screen.container.querySelector<HTMLElement>("#long-find-host")!;
  disposeScrollbars = installXtworkScrollbars(document, { forceMode: "classic" });

  let snippetCalls = 0;
  const selectedGlobal: number[] = [];
  const unregister = registerScrollProvider(scroller, {
    getSearchTicks: () =>
      Array.from({ length: 21 }, (_, i) => ({
        id: `msg-${i + 1}:0:${i}`,
        ratio: (i + 0.5) / 21,
        active: i === 0,
        matchIndex: i,
        getSnippet: () => {
          snippetCalls += 1;
          return { before: "记录 ", match: "归档编号", after: ` ${String(i + 1).padStart(2, "0")}` };
        },
      })),
    onSelectSearchTick: (tick, localIdx) => {
      selectedGlobal.push(typeof tick.matchIndex === "number" ? tick.matchIndex : localIdx);
    },
  });
  await waitFrames(6);

  const tickNodes = Array.from(document.querySelectorAll<HTMLElement>(".xtwork-sb-tick"));
  expect(tickNodes.length).toBe(21);
  expect(snippetCalls).toBe(0);
  const tops = tickNodes.map((node) => parseFloat(node.style.top));
  for (let i = 1; i < tops.length; i += 1) {
    expect(tops[i]!).toBeGreaterThan(tops[i - 1]!);
  }

  const targetTickRect = tickNodes[13]!.getBoundingClientRect();
  scroller.dispatchEvent(
    new PointerEvent("pointermove", {
      clientX: targetTickRect.left + targetTickRect.width / 2,
      clientY: targetTickRect.top + targetTickRect.height / 2,
      bubbles: true,
    }),
  );
  await waitFrames(3);
  expect(snippetCalls).toBe(1);
  const card = document.querySelector<HTMLElement>(".xtwork-sb-card");
  expect(card?.getAttribute("data-open")).toBe("true");
  expect(card?.textContent).toContain("归档编号 14");

  scroller.dispatchEvent(
    new PointerEvent("pointerdown", {
      button: 0,
      clientX: targetTickRect.left + targetTickRect.width / 2,
      clientY: targetTickRect.top + targetTickRect.height / 2,
      bubbles: true,
    }),
  );
  await waitFrames(2);
  expect(selectedGlobal).toEqual([13]);
  unregister();
});

it("keeps thumb drag responsive under 220 dense search ticks, preserves flex-col-reverse native scrollbars, ignores opt-out animations, and lets textarea double-click pass through", async () => {
  const selectedTicks: number[] = [];

  await using screen = await render(
    <div style={{ display: "flex", gap: 20, padding: 16 }}>
      <div id="dense-scroller" style={{ width: 380, height: 320, overflowY: "auto" }}>
        <div style={{ height: 6400 }} />
      </div>
      <div
        id="reverse-transcript"
        style={{
          width: 240,
          height: 160,
          overflowY: "auto",
          display: "flex",
          flexDirection: "column-reverse",
        }}
      >
        <div style={{ height: 600 }}>语音转写行</div>
      </div>
      <div id="holo-ignore" data-xtwork-scroll="ignore" style={{ width: 120, height: 80 }}>
        卡面
      </div>
      <textarea
        id="select-textarea"
        defaultValue={"选中测试文本\n".repeat(60)}
        style={{ width: 240, height: 140, padding: "4px 8px", overflowY: "auto" }}
      />
      <textarea
        id="tight-textarea"
        defaultValue={"紧凑文本框\n".repeat(60)}
        style={{ width: 200, height: 120, padding: "4px 4px", overflowY: "auto" }}
      />
      <div
        id="rtl-box"
        dir="rtl"
        style={{ width: 200, height: 120, overflow: "auto", direction: "rtl" }}
      >
        <div style={{ width: 600, height: 400 }}>RTL</div>
      </div>
    </div>,
    { router: false },
  );

  disposeScrollbars = installXtworkScrollbars(document, { forceMode: "classic" });
  const denseScroller = screen.container.querySelector<HTMLElement>("#dense-scroller")!;
  const unregister = registerScrollProvider(denseScroller, {
    getSearchTicks: () =>
      Array.from({ length: 220 }, (_, i) => ({
        id: `dense-${i}`,
        ratio: i / 219,
        active: i === 0,
        matchIndex: i,
      })),
    onSelectSearchTick: (tick, localIdx) => {
      selectedTicks.push(typeof tick.matchIndex === "number" ? tick.matchIndex : localIdx);
    },
  });
  await waitFrames(8);

  const holoIgnore = screen.container.querySelector<HTMLElement>("#holo-ignore")!;
  let ignoredFrames = 0;
  const origRaf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    ignoredFrames += 1;
    return origRaf(cb);
  }) as typeof window.requestAnimationFrame;
  holoIgnore.style.transform = "rotateX(4deg) rotateY(-3deg)";
  await new Promise((r) => setTimeout(r, 120));
  window.requestAnimationFrame = origRaf;
  expect(ignoredFrames).toBe(0);

  const denseTrack = Array.from(
    document.querySelectorAll<HTMLElement>('.xtwork-sb-track[data-axis="y"]'),
  ).find((el) => {
    const r = el.getBoundingClientRect();
    const sr = denseScroller.getBoundingClientRect();
    return Math.abs(r.right - sr.right) <= 4 && Math.abs(r.top - sr.top) <= 4;
  })!;
  const thumb = denseTrack.querySelector<HTMLElement>(".xtwork-sb-thumb")!;
  const thumbRect = thumb.getBoundingClientRect();

  denseScroller.dispatchEvent(
    new PointerEvent("pointerdown", {
      button: 0,
      buttons: 1,
      bubbles: true,
      cancelable: true,
      pointerId: 41,
      clientX: thumbRect.left + thumbRect.width / 2,
      clientY: thumbRect.top + thumbRect.height / 2,
      pointerType: "mouse",
    }),
  );
  window.dispatchEvent(
    new PointerEvent("pointermove", {
      button: 0,
      buttons: 1,
      bubbles: true,
      pointerId: 41,
      clientX: thumbRect.left + thumbRect.width / 2,
      clientY: thumbRect.top + 160,
      pointerType: "mouse",
    }),
  );
  window.dispatchEvent(
    new PointerEvent("pointerup", {
      button: 0,
      buttons: 0,
      bubbles: true,
      pointerId: 41,
      clientX: thumbRect.left + thumbRect.width / 2,
      clientY: thumbRect.top + 160,
      pointerType: "mouse",
    }),
  );
  await waitFrames(4);

  expect(selectedTicks).toEqual([]);
  expect(denseScroller.scrollTop).toBeGreaterThan(1000);

  const reverseBox = screen.container.querySelector<HTMLElement>("#reverse-transcript")!;
  expect(reverseBox.getAttribute("data-xtwork-scroll")).not.toBe("managed");

  const rtlBox = screen.container.querySelector<HTMLElement>("#rtl-box")!;
  expect(rtlBox.getAttribute("data-xtwork-scroll")).not.toBe("managed");

  const textarea = screen.container.querySelector<HTMLTextAreaElement>("#select-textarea")!;
  const taRect = textarea.getBoundingClientRect();
  for (const offset of [9, 11, 13]) {
    const edgeDown = new PointerEvent("pointerdown", {
      button: 0,
      buttons: 1,
      detail: 1,
      bubbles: true,
      cancelable: true,
      pointerId: 40 + offset,
      clientX: taRect.right - offset,
      clientY: taRect.top + 80,
      pointerType: "mouse",
    });
    textarea.dispatchEvent(edgeDown);
    expect(edgeDown.defaultPrevented).toBe(false);
    expect(textarea.scrollTop).toBe(0);
  }

  const tightTextarea = screen.container.querySelector<HTMLTextAreaElement>("#tight-textarea")!;
  const tightRect = tightTextarea.getBoundingClientRect();
  const tightDown = new PointerEvent("pointerdown", {
    button: 0,
    buttons: 1,
    detail: 1,
    bubbles: true,
    cancelable: true,
    pointerId: 59,
    clientX: tightRect.right - 6,
    clientY: tightRect.top + 30,
    pointerType: "mouse",
  });
  tightTextarea.dispatchEvent(tightDown);
  expect(tightDown.defaultPrevented).toBe(false);

  const dblDown = new PointerEvent("pointerdown", {
    button: 0,
    buttons: 1,
    detail: 2,
    bubbles: true,
    cancelable: true,
    pointerId: 42,
    clientX: taRect.right - 3,
    clientY: taRect.top + 18,
    pointerType: "mouse",
  });
  textarea.dispatchEvent(dblDown);
  expect(dblDown.defaultPrevented).toBe(false);

  let fakeScrollTop = 0;
  const origDesc = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!;
  Object.defineProperty(denseScroller, "scrollTop", {
    configurable: true,
    get: () => fakeScrollTop,
    set: (v: number) => {
      fakeScrollTop = v;
    },
  });
  for (const val of [0, -6, -34, 0, 46]) {
    fakeScrollTop = val;
    denseScroller.dispatchEvent(new Event("scroll", { bubbles: true }));
    await waitFrames(3);
    expect(denseScroller.getAttribute("data-xtwork-scroll")).toBe("managed");
    expect(denseScroller.offsetWidth - denseScroller.clientWidth).toBe(0);
    if (val <= 0) {
      const thumbTop = Number.parseFloat(
        thumb.style.transform.match(/translate3d\([^,]+,\s*([-\d.]+)px/)?.[1] ?? "0",
      );
      expect(thumbTop).toBe(0);
    }
  }
  Object.defineProperty(denseScroller, "scrollTop", origDesc);

  unregister();
});
