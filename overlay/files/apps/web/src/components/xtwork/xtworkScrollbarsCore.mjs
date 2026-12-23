const EDGE_INSET = 3;
const END_INSET = 3;
const TRACK_THICKNESS = 8;
const HOVER_PROXIMITY = 16;
const THUMB_MIN = 32;
const THUMB_MAX_RATIO = 0.4;
const THUMB_SMOOTH_RATE = 14;
const OVERLAY_HIDE_MS = 800;
const PAGE_SCROLL_RATIO = 0.9;
const PAGE_SCROLL_MS = 260;
const SEARCH_JUMP_MS = 420;
const LANDMARK_JUMP_MS = 260;
const LANDMARK_OFFSET_EDGE = 14;
const LANDMARK_READING_LINE = 0.3;
const LANDMARK_STAGGER_MS = 180;
const CARD_EDGE_OFFSET = 44;
const CARD_VIEWPORT_MARGIN = 8;
const TICK_HIT_TOLERANCE = 5;
const LANDMARK_HIT_TOLERANCE = 6;
const OVERFLOW_EPSILON = 1.5;

const IGNORED_TAGS = new Set([
  "IFRAME",
  "SELECT",
  "OPTION",
  "OPTGROUP",
  "CANVAS",
  "VIDEO",
  "AUDIO",
  "SVG",
  "SCRIPT",
  "STYLE",
]);

const SKIP_SUBTREE_TAGS = new Set([
  "SVG",
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "TEMPLATE",
  "IFRAME",
  "SELECT",
  "CANVAS",
  "VIDEO",
  "AUDIO",
]);

const SKIP_SCAN_TAGS = new Set([
  "SPAN",
  "A",
  "B",
  "I",
  "U",
  "S",
  "EM",
  "STRONG",
  "SMALL",
  "SUB",
  "SUP",
  "BR",
  "HR",
  "IMG",
  "PATH",
  "CIRCLE",
  "RECT",
  "LINE",
  "POLYGON",
  "POLYLINE",
  "G",
  "DEFS",
  "USE",
  "SYMBOL",
  "OPTION",
  "OPTGROUP",
  "LINK",
  "META",
]);

const INTERACTIVE_SELECTOR =
  'button,a[href],input,select,textarea,[role="button"],[role="link"],[role="switch"],[role="checkbox"],[role="radio"],[role="menuitem"],[role="option"],[contenteditable="true"]';

const POPUP_SELECTOR =
  '[data-slot="dialog-popup"],[data-slot="sheet-popup"],[data-slot="popover-popup"],[data-slot="menu-popup"],[data-slot="select-popup"],[data-slot="combobox-popup"],[data-slot="autocomplete-popup"],[role="dialog"],[role="menu"],[role="listbox"]';

const providersByElement = new WeakMap();
const coordinatorsByDocument = new WeakMap();

export function computeThumbMetrics({ clientSize, scrollSize, scrollPos, trackLength }) {
  const safeTrack = Math.max(0, trackLength);
  const maxScroll = Math.max(0, scrollSize - clientSize);
  if (maxScroll <= OVERFLOW_EPSILON || clientSize <= 0 || safeTrack <= 0) {
    return { needed: false, targetLength: 0, offset: 0, maxScroll: 0, maxTravel: 0 };
  }
  const raw = (clientSize / scrollSize) * safeTrack;
  const maxLen = safeTrack * THUMB_MAX_RATIO;
  const minLen = Math.min(THUMB_MIN, safeTrack);
  const clamped = Math.min(safeTrack, Math.max(minLen, Math.min(raw, Math.max(minLen, maxLen))));
  const maxTravel = Math.max(0, safeTrack - clamped);
  const clampedScroll = Math.max(0, Math.min(maxScroll, Math.abs(scrollPos)));
  const ratio = maxScroll > 0 ? clampedScroll / maxScroll : 0;
  const offset = scrollPos < 0 ? maxTravel - ratio * maxTravel : ratio * maxTravel;
  return {
    needed: true,
    targetLength: clamped,
    offset,
    maxScroll,
    maxTravel,
  };
}

export function smoothThumbLength(currentLength, targetLength, dtSeconds, reducedMotion) {
  if (
    reducedMotion ||
    !Number.isFinite(currentLength) ||
    currentLength <= 0 ||
    Math.abs(targetLength - currentLength) < 0.25
  ) {
    return targetLength;
  }
  const dt = Math.max(0, Math.min(0.05, dtSeconds));
  const alpha = 1 - Math.exp(-THUMB_SMOOTH_RATE * dt);
  const next = currentLength + (targetLength - currentLength) * alpha;
  return Math.abs(targetLength - next) < 0.25 ? targetLength : next;
}

export function computeLandmarkWidth(distancePx) {
  const normalized = Math.max(0, 1 - Math.abs(distancePx) / 100);
  return 6 + 20 * Math.pow(normalized, 1.6);
}

export function resolveActiveLandmarkIndex(landmarks, readingLinePos) {
  if (!Array.isArray(landmarks) || landmarks.length === 0) return -1;
  let active = 0;
  for (let i = 0; i < landmarks.length; i += 1) {
    const pos = landmarks[i].position;
    if (pos <= readingLinePos) {
      active = i;
    } else {
      break;
    }
  }
  return active;
}

export function computeStickyHorizontalGeometry({
  elRect,
  visibleTop,
  visibleBottom,
  trackHeight = TRACK_THICKNESS,
  insetEdge = EDGE_INSET,
}) {
  const normalTop = elRect.bottom - insetEdge - trackHeight;
  const sticky =
    elRect.height > 44 &&
    elRect.top < visibleBottom - 28 &&
    elRect.bottom > visibleBottom + 2 &&
    visibleBottom > visibleTop + 24;
  if (!sticky) {
    return { sticky: false, top: normalTop };
  }
  return {
    sticky: true,
    top: visibleBottom - 2 - trackHeight,
  };
}

function isWordChar(ch) {
  return /[A-Za-z0-9_]/.test(ch);
}

export function extractWordBoundarySnippet(text, matchStart, matchEnd, beforeMax = 30, afterMax = 44) {
  const source = String(text ?? "");
  const len = source.length;
  const start = Math.max(0, Math.min(len, matchStart));
  const end = Math.max(start, Math.min(len, matchEnd));

  let left = Math.max(0, start - beforeMax);
  if (left > 0 && isWordChar(source[left]) && isWordChar(source[left - 1])) {
    let advanced = left;
    while (advanced < start && isWordChar(source[advanced])) advanced += 1;
    while (advanced < start && /\s/.test(source[advanced])) advanced += 1;
    if (advanced < start) left = advanced;
  }

  let right = Math.min(len, end + afterMax);
  if (right < len && isWordChar(source[right - 1]) && isWordChar(source[right])) {
    let backed = right;
    while (backed > end && isWordChar(source[backed - 1])) backed -= 1;
    while (backed > end && /\s/.test(source[backed - 1])) backed -= 1;
    if (backed > end) right = backed;
  }

  const normalize = (value) => value.replace(/\s+/g, " ");
  let before = normalize(source.slice(left, start)).trimStart();
  const match = normalize(source.slice(start, end));
  let after = normalize(source.slice(end, right)).trimEnd();

  if (left > 0 && before.length > 0) before = `…${before}`;
  if (right < len && after.length > 0) after = `${after}…`;

  return { before, match, after };
}

export function measureScrollbarMode(doc = document) {
  const root = doc.body || doc.documentElement;
  if (!root) return "overlay";
  const host = doc.createElement("div");
  host.setAttribute("data-xtwork-scroll-probe", "true");
  host.setAttribute("aria-hidden", "true");
  host.style.cssText =
    "all:initial;position:fixed;top:-9999px;left:-9999px;width:100px;height:100px;visibility:hidden;pointer-events:none;contain:strict;";
  let probe = host;
  if (typeof host.attachShadow === "function") {
    try {
      const shadow = host.attachShadow({ mode: "open" });
      probe = doc.createElement("div");
      probe.style.cssText =
        "all:initial;display:block;width:100px;height:100px;overflow:scroll;border:0;padding:0;margin:0;box-sizing:content-box;scrollbar-width:auto;scrollbar-gutter:auto;";
      shadow.appendChild(probe);
    } catch {
      probe = host;
      host.style.overflow = "scroll";
      host.style.scrollbarWidth = "auto";
    }
  } else {
    host.style.overflow = "scroll";
    host.style.scrollbarWidth = "auto";
  }
  root.appendChild(host);
  const width = probe.offsetWidth - probe.clientWidth;
  host.remove();
  return width > 0 ? "classic" : "overlay";
}

function easeOutCubic(t) {
  return 1 - Math.pow(1 - t, 3);
}

function isReducedMotion(win) {
  return Boolean(win?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
}

function isCoarseTouchOnly(win) {
  return Boolean(win?.matchMedia?.("(hover: none) and (pointer: coarse)")?.matches);
}

function isForcedColors(win) {
  return Boolean(win?.matchMedia?.("(forced-colors: active)")?.matches);
}

function isScrollableOverflowValue(value) {
  return value === "auto" || value === "scroll" || value === "overlay";
}

function isExcludedElement(el) {
  if (!(el instanceof Element)) return true;
  if (IGNORED_TAGS.has(el.tagName)) return true;
  if (el.hasAttribute("data-xtwork-scroll-probe")) return true;
  if (el.closest('[data-xtwork-scroll-host="true"]')) return true;
  if (el.getAttribute("data-xtwork-scroll") === "native") return true;
  if (el.getAttribute("data-xtwork-scroll") === "ignore") return true;
  if (el.classList.contains("t3-ghostty-input")) return true;
  if (el.tagName === "TEXTAREA") {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 4 || rect.height <= 4) return true;
  }
  return false;
}

function hasScrollableStyle(el, win) {
  if (isExcludedElement(el)) return false;
  if (el === el.ownerDocument.documentElement || el === el.ownerDocument.body) return false;
  const style = win.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden") return false;
  if (el.tagName === "TEXTAREA") {
    return style.overflowY !== "hidden" || style.overflowX !== "hidden";
  }
  return isScrollableOverflowValue(style.overflowY) || isScrollableOverflowValue(style.overflowX);
}

function isScrollableElement(el, win) {
  if (!hasScrollableStyle(el, win)) return false;
  const style = win.getComputedStyle(el);
  const canY =
    (isScrollableOverflowValue(style.overflowY) || el.tagName === "TEXTAREA") &&
    el.scrollHeight > el.clientHeight + OVERFLOW_EPSILON;
  const canX =
    isScrollableOverflowValue(style.overflowX) &&
    el.scrollWidth > el.clientWidth + OVERFLOW_EPSILON;
  return canY || canX;
}

function findClipRect(el, win) {
  const vw = win.innerWidth;
  const vh = win.innerHeight;
  let top = 0;
  let left = 0;
  let right = vw;
  let bottom = vh;
  let node = el.parentElement;
  while (node && node !== el.ownerDocument.documentElement) {
    const style = win.getComputedStyle(node);
    const clipX =
      style.overflowX === "hidden" ||
      style.overflowX === "clip" ||
      style.overflowX === "auto" ||
      style.overflowX === "scroll";
    const clipY =
      style.overflowY === "hidden" ||
      style.overflowY === "clip" ||
      style.overflowY === "auto" ||
      style.overflowY === "scroll";
    if (clipX || clipY) {
      const rect = node.getBoundingClientRect();
      if (clipX) {
        left = Math.max(left, rect.left);
        right = Math.min(right, rect.right);
      }
      if (clipY) {
        top = Math.max(top, rect.top);
        const insetAttr = node.getAttribute("data-xtwork-bottom-inset");
        const provider = providersByElement.get(node);
        const providerInset = provider?.getBottomInset ? provider.getBottomInset() : 0;
        const inset = Math.max(
          Number.isFinite(Number(insetAttr)) ? Number(insetAttr) : 0,
          Number.isFinite(providerInset) ? providerInset : 0,
        );
        bottom = Math.min(bottom, rect.bottom - Math.max(0, inset));
      }
    }
    node = node.parentElement;
  }
  return { top, left, right, bottom };
}

function autoCollectHeadingLandmarks(el) {
  const headings = el.querySelectorAll("h1,h2,h3,h4,h5,h6");
  if (headings.length < 2) return [];
  const elRect = el.getBoundingClientRect();
  const baseTop = el.scrollTop - elRect.top;
  const maxScroll = Math.max(1, el.scrollHeight - el.clientHeight);
  const items = [];
  for (let i = 0; i < headings.length; i += 1) {
    const h = headings[i];
    const title = (h.textContent || "").replace(/\s+/g, " ").trim();
    if (!title) continue;
    const rect = h.getBoundingClientRect();
    const pos = Math.max(0, rect.top + baseTop);
    items.push({
      id: `heading-${i}`,
      ratio: Math.max(0, Math.min(1, pos / Math.max(1, el.scrollHeight))),
      position: pos,
      primary: title,
      secondary: "",
      targetTop: Math.max(0, Math.min(maxScroll, pos - 24)),
      element: h,
    });
  }
  return items;
}

function autoResolveGroupLabel(el, sampleClientY) {
  const markers = el.querySelectorAll("[data-xtwork-scroll-group]");
  if (markers.length === 0) return null;
  const elRect = el.getBoundingClientRect();
  const probeY = Number.isFinite(sampleClientY) ? sampleClientY : elRect.top + elRect.height * 0.5;
  let current = null;
  for (let i = 0; i < markers.length; i += 1) {
    const m = markers[i];
    const label = (m.getAttribute("data-xtwork-scroll-group") || m.textContent || "")
      .replace(/\s+/g, " ")
      .trim();
    if (!label) continue;
    const rect = m.getBoundingClientRect();
    if (rect.top <= probeY || current === null) {
      current = label;
    } else {
      break;
    }
  }
  return current;
}

export function smoothScrollElementTo(el, axis, target, durationMs, onCancelRef) {
  const win = el.ownerDocument.defaultView;
  const reduced = isReducedMotion(win);
  const prop = axis === "x" ? "scrollLeft" : "scrollTop";
  const max =
    axis === "x"
      ? Math.max(0, el.scrollWidth - el.clientWidth)
      : Math.max(0, el.scrollHeight - el.clientHeight);
  const clamped = Math.max(0, Math.min(max, target));
  if (reduced || durationMs <= 0 || !win) {
    el[prop] = clamped;
    return () => {};
  }
  const start = el[prop];
  const delta = clamped - start;
  if (Math.abs(delta) < 1) {
    el[prop] = clamped;
    return () => {};
  }
  let rafId = 0;
  let cancelled = false;
  const startTime = win.performance.now();
  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    if (rafId) win.cancelAnimationFrame(rafId);
    el.removeEventListener("wheel", cancel);
    el.removeEventListener("touchstart", cancel);
    el.removeEventListener("pointerdown", cancel);
    win.removeEventListener("keydown", cancel);
  };
  el.addEventListener("wheel", cancel, { passive: true, once: true });
  el.addEventListener("touchstart", cancel, { passive: true, once: true });
  el.addEventListener("pointerdown", cancel, { passive: true, once: true });
  win.addEventListener("keydown", cancel, { passive: true, once: true });
  const step = (now) => {
    if (cancelled) return;
    const progress = Math.min(1, (now - startTime) / durationMs);
    el[prop] = start + delta * easeOutCubic(progress);
    if (progress < 1) {
      rafId = win.requestAnimationFrame(step);
    } else {
      cancel();
    }
  };
  rafId = win.requestAnimationFrame(step);
  if (onCancelRef) onCancelRef.cancel = cancel;
  return cancel;
}

export function registerScrollProvider(el, provider) {
  if (!el) return () => {};
  providersByElement.set(el, provider);
  const coord = coordinatorsByDocument.get(el.ownerDocument);
  if (coord) {
    coord.track(el);
    coord.requestUpdate();
  }
  return () => {
    if (providersByElement.get(el) === provider) {
      providersByElement.delete(el);
      const c = coordinatorsByDocument.get(el.ownerDocument);
      c?.requestUpdate();
    }
  };
}

export function unregisterScrollProvider(el) {
  if (!el) return;
  providersByElement.delete(el);
  coordinatorsByDocument.get(el.ownerDocument)?.requestUpdate();
}

export function notifyScrollProviderUpdated(el) {
  if (!el) return;
  const coord = coordinatorsByDocument.get(el.ownerDocument);
  if (coord) {
    coord.track(el);
    coord.requestUpdate();
  }
}

function setAttrIfChanged(el, name, value) {
  if (value === null || value === undefined) {
    if (el.hasAttribute(name)) el.removeAttribute(name);
    return;
  }
  const str = String(value);
  if (el.getAttribute(name) !== str) el.setAttribute(name, str);
}

function setPropIfChanged(el, name, value) {
  if (el.style.getPropertyValue(name) !== value) {
    el.style.setProperty(name, value);
  }
}

export function installXtworkScrollbars(doc = document, options = {}) {
  const existing = coordinatorsByDocument.get(doc);
  if (existing) {
    existing.refCount += 1;
    return () => existing.release();
  }

  const win = doc.defaultView;
  if (!win || !doc.body) {
    return () => {};
  }

  const mainHost = doc.createElement("div");
  mainHost.setAttribute("data-xtwork-scroll-host", "true");
  mainHost.setAttribute("data-layer", "main");
  mainHost.setAttribute("aria-hidden", "true");
  doc.body.appendChild(mainHost);

  const popupHost = doc.createElement("div");
  popupHost.setAttribute("data-xtwork-scroll-host", "true");
  popupHost.setAttribute("data-layer", "popup");
  popupHost.setAttribute("aria-hidden", "true");
  doc.body.appendChild(popupHost);

  const cardEl = doc.createElement("div");
  cardEl.className = "xtwork-sb-card";
  cardEl.setAttribute("data-open", "false");
  popupHost.appendChild(cardEl);

  const pillEl = doc.createElement("div");
  pillEl.className = "xtwork-sb-pill";
  pillEl.setAttribute("data-open", "false");
  popupHost.appendChild(pillEl);

  let mode = typeof options.forceMode === "string" ? options.forceMode : measureScrollbarMode(doc);
  let rafId = null;
  let lastFrameTime = 0;
  let dirty = true;
  let pointerX = -9999;
  let pointerY = -9999;
  let pointerButtons = 0;
  let activeDrag = null;
  let hoveredController = null;
  let hoveredTick = null;
  let hoveredLandmark = null;
  let passthroughMode = false;
  let disposed = false;

  const controllers = new Map();
  const cancelScrollMap = new WeakMap();

  const applyModeToAll = () => {
    setAttrIfChanged(doc.documentElement, "data-xtwork-scrollbar-mode", mode);
    for (const ctrl of controllers.values()) {
      setAttrIfChanged(ctrl.yTrack, "data-mode", mode);
      setAttrIfChanged(ctrl.xTrack, "data-mode", mode);
    }
    requestUpdate();
  };

  const remeasureMode = () => {
    if (typeof options.forceMode === "string") return;
    const next = measureScrollbarMode(doc);
    if (next !== mode) {
      mode = next;
      applyModeToAll();
    } else {
      requestUpdate();
    }
  };

  const setCardContent = (data, anchorRight, anchorY) => {
    if (!data || isCoarseTouchOnly(win) || isForcedColors(win)) {
      setAttrIfChanged(cardEl, "data-open", "false");
      return;
    }
    cardEl.replaceChildren();
    if (data.kind === "search") {
      const p = doc.createElement("div");
      p.className = "xtwork-sb-card-snippet";
      if (data.before) p.append(doc.createTextNode(data.before));
      if (data.match) {
        const mark = doc.createElement("mark");
        mark.className = "xtwork-sb-mark";
        mark.textContent = data.match;
        p.append(mark);
      }
      if (data.after) p.append(doc.createTextNode(data.after));
      cardEl.append(p);
    } else {
      const primary = doc.createElement("div");
      primary.className = "xtwork-sb-card-primary";
      primary.setAttribute("data-lines", data.secondary ? "1" : "2");
      primary.textContent = data.primary || "";
      cardEl.append(primary);
      if (data.secondary) {
        const secondary = doc.createElement("div");
        secondary.className = "xtwork-sb-card-secondary";
        secondary.textContent = data.secondary;
        cardEl.append(secondary);
      }
    }
    setAttrIfChanged(cardEl, "data-open", "true");
    const cardRect = cardEl.getBoundingClientRect();
    const cardW = cardRect.width || Math.min(330, win.innerWidth - 60);
    const cardH = cardRect.height || 64;
    const left = Math.max(
      CARD_VIEWPORT_MARGIN,
      Math.min(win.innerWidth - cardW - CARD_VIEWPORT_MARGIN, anchorRight - CARD_EDGE_OFFSET - cardW),
    );
    const top = Math.max(
      CARD_VIEWPORT_MARGIN,
      Math.min(win.innerHeight - cardH - CARD_VIEWPORT_MARGIN, anchorY - cardH / 2),
    );
    cardEl.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
  };

  const hideCard = () => {
    setAttrIfChanged(cardEl, "data-open", "false");
  };

  const updatePill = (label, anchorRight, centerY) => {
    if (!label) {
      setAttrIfChanged(pillEl, "data-open", "false");
      return;
    }
    if (pillEl.textContent !== label) pillEl.textContent = label;
    setAttrIfChanged(pillEl, "data-open", "true");
    const pillRect = pillEl.getBoundingClientRect();
    const pillW = pillRect.width || 120;
    const pillH = pillRect.height || 36;
    const left = Math.max(
      CARD_VIEWPORT_MARGIN,
      Math.min(win.innerWidth - pillW - CARD_VIEWPORT_MARGIN, anchorRight - 24 - pillW),
    );
    const top = Math.max(
      pillH / 2 + CARD_VIEWPORT_MARGIN,
      Math.min(win.innerHeight - pillH / 2 - CARD_VIEWPORT_MARGIN, centerY),
    );
    pillEl.style.left = `${Math.round(left)}px`;
    pillEl.style.top = `${Math.round(top)}px`;
  };

  const hidePill = () => {
    setAttrIfChanged(pillEl, "data-open", "false");
  };

  const cancelPendingScroll = (el) => {
    const ref = cancelScrollMap.get(el);
    if (ref?.cancel) {
      ref.cancel();
      ref.cancel = null;
    }
  };

  const scrollTarget = (el, axis, target, durationMs) => {
    cancelPendingScroll(el);
    const provider = providersByElement.get(el);
    if (provider?.scrollToOffset) {
      provider.scrollToOffset(axis, target, isReducedMotion(win) ? 0 : durationMs);
      return;
    }
    const ref = { cancel: null };
    cancelScrollMap.set(el, ref);
    smoothScrollElementTo(el, axis, target, durationMs, ref);
  };

  const createTrackElements = (axis) => {
    const track = doc.createElement("div");
    track.className = "xtwork-sb-track";
    track.setAttribute("data-axis", axis);
    track.setAttribute("data-mode", mode);
    track.setAttribute("data-visible", "false");
    track.setAttribute("data-active", "false");
    track.setAttribute("data-hovered", "false");
    track.setAttribute("data-dragging", "false");
    track.setAttribute("data-sticky", "false");
    track.style.display = "none";

    const hit = doc.createElement("div");
    hit.className = "xtwork-sb-hit";
    track.appendChild(hit);

    const thumb = doc.createElement("div");
    thumb.className = "xtwork-sb-thumb";
    track.appendChild(thumb);

    let ticksWrap = null;
    if (axis === "y") {
      ticksWrap = doc.createElement("div");
      ticksWrap.className = "xtwork-sb-ticks";
      track.appendChild(ticksWrap);
    }

    return { track, hit, thumb, ticksWrap };
  };

  const createController = (el) => {
    const inPopup = Boolean(el.closest(POPUP_SELECTOR));
    const host = inPopup ? popupHost : mainHost;
    const y = createTrackElements("y");
    const x = createTrackElements("x");
    const landmarksWrap = doc.createElement("div");
    landmarksWrap.className = "xtwork-sb-landmarks";
    landmarksWrap.setAttribute("data-open", "false");
    landmarksWrap.style.display = "none";

    host.appendChild(y.track);
    host.appendChild(x.track);
    host.appendChild(landmarksWrap);

    setAttrIfChanged(el, "data-xtwork-scroll", "managed");

    const ctrl = {
      el,
      host,
      inPopup,
      yTrack: y.track,
      yHit: y.hit,
      yThumb: y.thumb,
      yTicksWrap: y.ticksWrap,
      xTrack: x.track,
      xHit: x.hit,
      xThumb: x.thumb,
      landmarksWrap,
      ySmoothLen: 0,
      xSmoothLen: 0,
      lastY: null,
      lastX: null,
      lastRect: null,
      lastClip: null,
      lastYTrackRect: null,
      lastXTrackRect: null,
      lastLandmarksRect: null,
      yHideTimer: 0,
      xHideTimer: 0,
      yActive: false,
      xActive: false,
      yHovered: false,
      xHovered: false,
      railHovered: false,
      renderedTickSignature: "",
      renderedLandmarkSignature: "",
      ticks: [],
      tickButtons: [],
      landmarks: [],
      landmarkButtons: [],
      readScrollTop() {
        const p = providersByElement.get(el);
        const vm = p?.getVirtualMetrics?.();
        return vm ? vm.scrollTop : el.scrollTop;
      },
      markActivity(axis) {
        if (axis === "y" || axis === "both") {
          ctrl.yActive = true;
          if (ctrl.yHideTimer) win.clearTimeout(ctrl.yHideTimer);
          ctrl.yHideTimer = win.setTimeout(() => {
            ctrl.yHideTimer = 0;
            ctrl.yActive = false;
            requestUpdate();
          }, OVERLAY_HIDE_MS);
        }
        if (axis === "x" || axis === "both") {
          ctrl.xActive = true;
          if (ctrl.xHideTimer) win.clearTimeout(ctrl.xHideTimer);
          ctrl.xHideTimer = win.setTimeout(() => {
            ctrl.xHideTimer = 0;
            ctrl.xActive = false;
            requestUpdate();
          }, OVERLAY_HIDE_MS);
        }
        requestUpdate();
      },
      destroy() {
        if (ctrl.yHideTimer) win.clearTimeout(ctrl.yHideTimer);
        if (ctrl.xHideTimer) win.clearTimeout(ctrl.xHideTimer);
        cancelPendingScroll(el);
        resizeObserver.unobserve(el);
        y.track.remove();
        x.track.remove();
        landmarksWrap.remove();
        el.removeAttribute("data-xtwork-scroll");
        el.removeAttribute("data-xtwork-overflow-y");
        el.removeAttribute("data-xtwork-overflow-x");
      },
    };

    resizeObserver.observe(el);
    return ctrl;
  };

  const track = (el) => {
    if (disposed || !(el instanceof Element)) return null;
    if (isExcludedElement(el)) return null;
    if (el === doc.documentElement || el === doc.body) return null;
    const existingCtrl = controllers.get(el);
    if (existingCtrl) return existingCtrl;
    const ctrl = createController(el);
    controllers.set(el, ctrl);
    return ctrl;
  };

  const untrack = (el) => {
    const ctrl = controllers.get(el);
    if (!ctrl) return;
    if (activeDrag?.ctrl === ctrl) {
      activeDrag = null;
      hidePill();
    }
    if (hoveredController === ctrl) {
      hoveredController = null;
      hideCard();
    }
    ctrl.destroy();
    controllers.delete(el);
  };

  const discoverAncestors = (node) => {
    let cur = node instanceof Element ? node : node?.parentElement;
    let depth = 0;
    while (cur && cur !== doc.body && cur !== doc.documentElement && depth < 8) {
      if (!controllers.has(cur) && hasScrollableStyle(cur, win)) {
        track(cur);
      }
      cur = cur.parentElement;
      depth += 1;
    }
  };

  const discoverInSubtree = (root) => {
    if (disposed || !(root instanceof Element)) return;
    if (isExcludedElement(root)) return;
    const check = (node) => {
      if (controllers.has(node) || isExcludedElement(node)) return;
      if (providersByElement.has(node) || node.tagName === "TEXTAREA") {
        if (hasScrollableStyle(node, win) || providersByElement.has(node)) {
          track(node);
        }
        return;
      }
      if (
        node.scrollHeight > node.clientHeight + OVERFLOW_EPSILON ||
        node.scrollWidth > node.clientWidth + OVERFLOW_EPSILON ||
        node.getAttribute("data-slot") === "scroll-area-viewport" ||
        node.hasAttribute("data-xtwork-scroll-lane") ||
        node.hasAttribute("data-xtwork-scroll-headings") ||
        node.hasAttribute("data-xtwork-scroll-groups") ||
        hasScrollableStyle(node, win)
      ) {
        if (hasScrollableStyle(node, win)) {
          track(node);
        }
      }
    };
    check(root);
    const walker = doc.createTreeWalker(root, win.NodeFilter.SHOW_ELEMENT, {
      acceptNode(node) {
        if (SKIP_SUBTREE_TAGS.has(node.tagName)) return win.NodeFilter.FILTER_REJECT;
        if (node.getAttribute?.("data-xtwork-scroll-host") === "true") {
          return win.NodeFilter.FILTER_REJECT;
        }
        if (SKIP_SCAN_TAGS.has(node.tagName)) return win.NodeFilter.FILTER_SKIP;
        return win.NodeFilter.FILTER_ACCEPT;
      },
    });
    let current = walker.nextNode();
    while (current) {
      check(current);
      current = walker.nextNode();
    }
  };

  const resizeObserver = new win.ResizeObserver(() => {
    requestUpdate();
  });

  const mutationObserver = new win.MutationObserver((mutations) => {
    if (disposed) return;
    let shouldUpdate = false;
    for (let i = 0; i < mutations.length; i += 1) {
      const m = mutations[i];
      if (m.type === "characterData") {
        const parent = m.target.parentElement;
        if (parent && !parent.closest('[data-xtwork-scroll-host="true"]')) {
          discoverAncestors(parent);
          shouldUpdate = true;
        }
      } else if (m.type === "childList") {
        if (m.target instanceof Element && !m.target.closest('[data-xtwork-scroll-host="true"]')) {
          discoverAncestors(m.target);
        }
        for (let j = 0; j < m.addedNodes.length; j += 1) {
          const added = m.addedNodes[j];
          if (added instanceof Element && !added.closest('[data-xtwork-scroll-host="true"]')) {
            discoverInSubtree(added);
            shouldUpdate = true;
          } else if (added.nodeType === 3 && m.target instanceof Element) {
            discoverAncestors(m.target);
            shouldUpdate = true;
          }
        }
        for (let j = 0; j < m.removedNodes.length; j += 1) {
          const removed = m.removedNodes[j];
          if (removed instanceof Element) {
            if (controllers.has(removed)) untrack(removed);
            shouldUpdate = true;
          }
        }
      } else if (m.type === "attributes" && m.target instanceof Element) {
        if (!m.target.closest('[data-xtwork-scroll-host="true"]')) {
          if (m.attributeName === "hidden" || m.attributeName === "class" || m.attributeName === "style") {
            discoverInSubtree(m.target);
          }
          discoverAncestors(m.target);
          shouldUpdate = true;
        }
      }
    }
    if (shouldUpdate) requestUpdate();
  });

  const syncSearchTicks = (ctrl, trackHeight) => {
    const provider = providersByElement.get(ctrl.el);
    const ticks = provider?.getSearchTicks ? provider.getSearchTicks() : [];
    ctrl.ticks = ticks;
    const signature = ticks
      .map((t) => `${t.id}:${Math.round(t.ratio * 1000)}:${t.active ? 1 : 0}`)
      .join("|");
    if (signature === ctrl.renderedTickSignature) {
      for (let i = 0; i < ctrl.tickButtons.length; i += 1) {
        const btn = ctrl.tickButtons[i];
        const t = ticks[i];
        if (t) {
          const topPx = `${Math.max(2, Math.min(trackHeight - 2, t.ratio * trackHeight))}px`;
          if (btn.style.top !== topPx) btn.style.top = topPx;
        }
      }
      return;
    }
    ctrl.renderedTickSignature = signature;
    ctrl.yTicksWrap.replaceChildren();
    ctrl.tickButtons = [];
    for (let i = 0; i < ticks.length; i += 1) {
      const tick = ticks[i];
      const btn = doc.createElement("div");
      btn.className = "xtwork-sb-tick";
      btn.setAttribute("aria-hidden", "true");
      btn.setAttribute("data-active", tick.active ? "true" : "false");
      btn.setAttribute("data-hovered", "false");
      btn.style.top = `${Math.max(2, Math.min(trackHeight - 2, tick.ratio * trackHeight))}px`;
      ctrl.yTicksWrap.appendChild(btn);
      ctrl.tickButtons.push(btn);
    }
  };

  const syncLandmarks = (ctrl, trackTop, trackHeight, rightEdge, scrollTop, visibleHeight) => {
    const provider = providersByElement.get(ctrl.el);
    let landmarks = [];
    if (provider?.getLandmarks) {
      landmarks = provider.getLandmarks();
    } else if (ctrl.el.getAttribute("data-xtwork-scroll-headings") === "auto") {
      landmarks = autoCollectHeadingLandmarks(ctrl.el);
    }
    ctrl.landmarks = landmarks;

    const railOpen =
      landmarks.length >= 2 &&
      !isCoarseTouchOnly(win) &&
      !isForcedColors(win) &&
      (ctrl.yHovered || ctrl.railHovered || (activeDrag?.ctrl === ctrl && activeDrag.axis === "y"));

    if (landmarks.length < 2) {
      ctrl.landmarksWrap.style.display = "none";
      setAttrIfChanged(ctrl.landmarksWrap, "data-open", "false");
      ctrl.lastLandmarksRect = null;
      return;
    }

    const railLeft = Math.round(rightEdge - LANDMARK_OFFSET_EDGE - 30);
    const railTop = Math.round(trackTop);
    const railHeight = Math.round(trackHeight);
    ctrl.landmarksWrap.style.display = "block";
    ctrl.landmarksWrap.style.transform = `translate3d(${railLeft}px, ${railTop}px, 0)`;
    ctrl.landmarksWrap.style.height = `${railHeight}px`;
    setAttrIfChanged(ctrl.landmarksWrap, "data-open", railOpen ? "true" : "false");
    ctrl.lastLandmarksRect = {
      left: railLeft,
      top: railTop,
      right: rightEdge - LANDMARK_OFFSET_EDGE,
      bottom: railTop + railHeight,
      height: railHeight,
    };

    const readingLine = scrollTop + visibleHeight * LANDMARK_READING_LINE;
    const activeIndex = resolveActiveLandmarkIndex(landmarks, readingLine);

    const signature = landmarks
      .map((item) => `${item.id}:${Math.round(item.ratio * 1000)}`)
      .join("|");

    if (signature !== ctrl.renderedLandmarkSignature) {
      ctrl.renderedLandmarkSignature = signature;
      ctrl.landmarksWrap.replaceChildren();
      ctrl.landmarkButtons = [];
      const denom = Math.max(1, landmarks.length - 1);
      for (let i = 0; i < landmarks.length; i += 1) {
        const item = landmarks[i];
        const btn = doc.createElement("div");
        btn.className = "xtwork-sb-landmark";
        btn.setAttribute("aria-hidden", "true");
        btn.style.setProperty("--xtwork-lm-delay", `${Math.round((i / denom) * LANDMARK_STAGGER_MS)}ms`);
        btn.style.top = `${Math.max(4, Math.min(trackHeight - 4, item.ratio * trackHeight))}px`;
        ctrl.landmarksWrap.appendChild(btn);
        ctrl.landmarkButtons.push(btn);
      }
    }

    for (let i = 0; i < ctrl.landmarkButtons.length; i += 1) {
      const btn = ctrl.landmarkButtons[i];
      const item = landmarks[i];
      if (!item) continue;
      const notchY = Math.max(4, Math.min(trackHeight - 4, item.ratio * trackHeight));
      const topPx = `${notchY}px`;
      if (btn.style.top !== topPx) btn.style.top = topPx;
      setAttrIfChanged(btn, "data-active", i === activeIndex ? "true" : "false");
      const isHoveredNotch = hoveredLandmark?.ctrl === ctrl && hoveredLandmark.index === i;
      setAttrIfChanged(btn, "data-hovered", isHoveredNotch ? "true" : "false");
      if (railOpen && (ctrl.yHovered || ctrl.railHovered) && pointerY > -9000) {
        const w = `${computeLandmarkWidth(pointerY - (trackTop + notchY)).toFixed(2)}px`;
        setPropIfChanged(btn, "--xtwork-lm-w", w);
      } else {
        setPropIfChanged(btn, "--xtwork-lm-w", "8px");
      }
    }
  };

  const frame = (now) => {
    rafId = null;
    if (disposed) return;
    const dt = lastFrameTime > 0 ? (now - lastFrameTime) / 1000 : 0.016;
    lastFrameTime = now;
    dirty = false;

    const reduced = isReducedMotion(win);
    const disabled = isCoarseTouchOnly(win) || isForcedColors(win);
    let keepAnimating = false;

    const snapshots = [];
    for (const [el, ctrl] of controllers) {
      if (!el.isConnected) {
        untrack(el);
        continue;
      }
      if (disabled) {
        ctrl.yTrack.style.display = "none";
        ctrl.xTrack.style.display = "none";
        ctrl.landmarksWrap.style.display = "none";
        ctrl.lastYTrackRect = null;
        ctrl.lastXTrackRect = null;
        ctrl.lastLandmarksRect = null;
        continue;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0 || el.closest("[inert]")) {
        snapshots.push({ ctrl, hidden: true });
        continue;
      }
      const style = win.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") {
        snapshots.push({ ctrl, hidden: true });
        continue;
      }
      const clip = findClipRect(el, win);
      const provider = providersByElement.get(el);
      const vm = provider?.getVirtualMetrics?.();
      const scrollTop = vm ? vm.scrollTop : el.scrollTop;
      const scrollHeight = vm ? vm.scrollHeight : el.scrollHeight;
      const clientHeight = vm ? vm.clientHeight : el.clientHeight;
      const scrollLeft = el.scrollLeft;
      const scrollWidth = el.scrollWidth;
      const clientWidth = el.clientWidth;
      const allowY = isScrollableOverflowValue(style.overflowY) || el.tagName === "TEXTAREA";
      const allowX = isScrollableOverflowValue(style.overflowX);
      const hasY = allowY && scrollHeight > clientHeight + OVERFLOW_EPSILON;
      const hasX = allowX && scrollWidth > clientWidth + OVERFLOW_EPSILON;
      const bottomInsetAttr = el.getAttribute("data-xtwork-bottom-inset");
      const ownBottomInset = Math.max(
        Number.isFinite(Number(bottomInsetAttr)) ? Number(bottomInsetAttr) : 0,
        provider?.getBottomInset ? provider.getBottomInset() : 0,
      );
      snapshots.push({
        ctrl,
        hidden: false,
        rect,
        clip,
        scrollTop,
        scrollHeight,
        clientHeight,
        scrollLeft,
        scrollWidth,
        clientWidth,
        hasY,
        hasX,
        ownBottomInset,
      });
    }

    for (let i = 0; i < snapshots.length; i += 1) {
      const snap = snapshots[i];
      const { ctrl } = snap;
      if (snap.hidden) {
        ctrl.yTrack.style.display = "none";
        ctrl.xTrack.style.display = "none";
        ctrl.landmarksWrap.style.display = "none";
        ctrl.lastYTrackRect = null;
        ctrl.lastXTrackRect = null;
        ctrl.lastLandmarksRect = null;
        setAttrIfChanged(ctrl.el, "data-xtwork-overflow-y", null);
        setAttrIfChanged(ctrl.el, "data-xtwork-overflow-x", null);
        continue;
      }

      const {
        rect,
        clip,
        scrollTop,
        scrollHeight,
        clientHeight,
        scrollLeft,
        scrollWidth,
        clientWidth,
        hasY,
        hasX,
        ownBottomInset,
      } = snap;
      ctrl.lastRect = rect;
      ctrl.lastClip = clip;

      setAttrIfChanged(ctrl.el, "data-xtwork-overflow-y", hasY ? "true" : null);
      setAttrIfChanged(ctrl.el, "data-xtwork-overflow-x", hasX ? "true" : null);

      if (ctrl.el.getAttribute("data-slot") === "scroll-area-viewport") {
        const yStart = `${Math.round(Math.max(0, scrollTop))}px`;
        const yEnd = `${Math.round(Math.max(0, scrollHeight - clientHeight - scrollTop))}px`;
        const xStart = `${Math.round(Math.max(0, scrollLeft))}px`;
        const xEnd = `${Math.round(Math.max(0, scrollWidth - clientWidth - scrollLeft))}px`;
        setPropIfChanged(ctrl.el, "--scroll-area-overflow-y-start", yStart);
        setPropIfChanged(ctrl.el, "--scroll-area-overflow-y-end", yEnd);
        setPropIfChanged(ctrl.el, "--scroll-area-overflow-x-start", xStart);
        setPropIfChanged(ctrl.el, "--scroll-area-overflow-x-end", xEnd);
        setAttrIfChanged(ctrl.el, "data-has-overflow-x", hasX ? "" : null);
        setAttrIfChanged(ctrl.el, "data-has-overflow-y", hasY ? "" : null);
        if (ctrl.el.hasAttribute("data-auto-tab")) {
          setAttrIfChanged(ctrl.el, "tabindex", hasX || hasY ? "0" : null);
        }
      }

      const visLeft = Math.max(rect.left, clip.left);
      const visRight = Math.min(rect.right, clip.right);
      const visTop = Math.max(rect.top, clip.top);
      const visBottom = Math.min(rect.bottom - ownBottomInset, clip.bottom);
      const visWidth = visRight - visLeft;
      const visHeight = visBottom - visTop;

      if (hasY && visWidth > 12 && visHeight > 12) {
        const yCorner = hasX ? TRACK_THICKNESS + END_INSET : 0;
        const trackTop = visTop + END_INSET;
        const trackHeight = Math.max(0, visHeight - END_INSET * 2 - yCorner);
        const trackLeft = visRight - EDGE_INSET - TRACK_THICKNESS;
        const m = computeThumbMetrics({
          clientSize: clientHeight,
          scrollSize: scrollHeight,
          scrollPos: scrollTop,
          trackLength: trackHeight,
        });

        if (m.needed && trackHeight > 0) {
          const nextLen = smoothThumbLength(ctrl.ySmoothLen, m.targetLength, dt, reduced);
          if (Math.abs(nextLen - m.targetLength) >= 0.25) keepAnimating = true;
          ctrl.ySmoothLen = nextLen;
          const maxTravel = Math.max(0, trackHeight - nextLen);
          const ratio = m.maxScroll > 0 ? Math.max(0, Math.min(1, Math.abs(scrollTop) / m.maxScroll)) : 0;
          const offset = scrollTop < 0 ? maxTravel - ratio * maxTravel : ratio * maxTravel;
          ctrl.lastY = { ...m, renderedLength: nextLen, offset, maxTravel };
          ctrl.lastYTrackRect = {
            left: trackLeft,
            top: trackTop,
            right: trackLeft + TRACK_THICKNESS,
            bottom: trackTop + trackHeight,
            width: TRACK_THICKNESS,
            height: trackHeight,
          };

          const draggingY = activeDrag?.ctrl === ctrl && activeDrag.axis === "y";
          const visible = mode === "classic" || ctrl.yActive || ctrl.yHovered || draggingY || ctrl.ticks.length > 0;
          ctrl.yTrack.style.display = "block";
          ctrl.yTrack.style.transform = `translate3d(${Math.round(trackLeft)}px, ${Math.round(trackTop)}px, 0)`;
          ctrl.yTrack.style.width = `${TRACK_THICKNESS}px`;
          ctrl.yTrack.style.height = `${Math.round(trackHeight)}px`;
          setAttrIfChanged(ctrl.yTrack, "data-visible", visible ? "true" : "false");
          setAttrIfChanged(ctrl.yTrack, "data-active", ctrl.yActive ? "true" : "false");
          setAttrIfChanged(ctrl.yTrack, "data-hovered", ctrl.yHovered ? "true" : "false");
          setAttrIfChanged(ctrl.yTrack, "data-dragging", draggingY ? "true" : "false");

          ctrl.yThumb.style.height = `${nextLen.toFixed(2)}px`;
          ctrl.yThumb.style.transform = `translate3d(0, ${offset.toFixed(2)}px, 0)`;

          syncSearchTicks(ctrl, trackHeight);
          syncLandmarks(ctrl, trackTop, trackHeight, visRight, scrollTop, Math.max(1, visHeight));

          if (draggingY) {
            const thumbCenterY = trackTop + offset + nextLen / 2;
            const sampleContentY = Math.max(
              0,
              Math.min(scrollHeight, scrollTop + (thumbCenterY - rect.top)),
            );
            const provider = providersByElement.get(ctrl.el);
            const label = provider?.getGroupLabel
              ? provider.getGroupLabel(scrollTop, clientHeight, scrollHeight, sampleContentY)
              : autoResolveGroupLabel(ctrl.el, thumbCenterY);
            updatePill(label, visRight, thumbCenterY);
          }
        } else {
          ctrl.yTrack.style.display = "none";
          ctrl.landmarksWrap.style.display = "none";
          ctrl.lastYTrackRect = null;
          ctrl.lastLandmarksRect = null;
        }
      } else {
        ctrl.yTrack.style.display = "none";
        ctrl.landmarksWrap.style.display = "none";
        ctrl.lastYTrackRect = null;
        ctrl.lastLandmarksRect = null;
      }

      if (hasX && visWidth > 12 && visBottom > visTop + 4) {
        const xCorner = hasY ? TRACK_THICKNESS + END_INSET : 0;
        const trackLeft = visLeft + END_INSET;
        const trackWidth = Math.max(0, visWidth - END_INSET * 2 - xCorner);
        const stickyGeom = computeStickyHorizontalGeometry({
          elRect: rect,
          visibleTop: clip.top,
          visibleBottom: clip.bottom,
          trackHeight: TRACK_THICKNESS,
          insetEdge: EDGE_INSET,
        });
        const m = computeThumbMetrics({
          clientSize: clientWidth,
          scrollSize: scrollWidth,
          scrollPos: scrollLeft,
          trackLength: trackWidth,
        });

        if (m.needed && trackWidth > 0 && stickyGeom.top >= clip.top - 4 && stickyGeom.top <= clip.bottom) {
          const nextLen = smoothThumbLength(ctrl.xSmoothLen, m.targetLength, dt, reduced);
          if (Math.abs(nextLen - m.targetLength) >= 0.25) keepAnimating = true;
          ctrl.xSmoothLen = nextLen;
          const maxTravel = Math.max(0, trackWidth - nextLen);
          const ratio = m.maxScroll > 0 ? Math.max(0, Math.min(1, Math.abs(scrollLeft) / m.maxScroll)) : 0;
          const offset = scrollLeft < 0 ? maxTravel - ratio * maxTravel : ratio * maxTravel;
          ctrl.lastX = { ...m, renderedLength: nextLen, offset, maxTravel, sticky: stickyGeom.sticky };
          ctrl.lastXTrackRect = {
            left: trackLeft,
            top: stickyGeom.top,
            right: trackLeft + trackWidth,
            bottom: stickyGeom.top + TRACK_THICKNESS,
            width: trackWidth,
            height: TRACK_THICKNESS,
          };

          const draggingX = activeDrag?.ctrl === ctrl && activeDrag.axis === "x";
          const visible =
            mode === "classic" || ctrl.xActive || ctrl.xHovered || draggingX || stickyGeom.sticky;
          ctrl.xTrack.style.display = "block";
          ctrl.xTrack.style.transform = `translate3d(${Math.round(trackLeft)}px, ${Math.round(stickyGeom.top)}px, 0)`;
          ctrl.xTrack.style.width = `${Math.round(trackWidth)}px`;
          ctrl.xTrack.style.height = `${TRACK_THICKNESS}px`;
          setAttrIfChanged(ctrl.xTrack, "data-sticky", stickyGeom.sticky ? "true" : "false");
          setAttrIfChanged(ctrl.xTrack, "data-visible", visible ? "true" : "false");
          setAttrIfChanged(ctrl.xTrack, "data-active", ctrl.xActive ? "true" : "false");
          setAttrIfChanged(ctrl.xTrack, "data-hovered", ctrl.xHovered ? "true" : "false");
          setAttrIfChanged(ctrl.xTrack, "data-dragging", draggingX ? "true" : "false");

          ctrl.xThumb.style.width = `${nextLen.toFixed(2)}px`;
          ctrl.xThumb.style.transform = `translate3d(${offset.toFixed(2)}px, 0, 0)`;
        } else {
          ctrl.xTrack.style.display = "none";
          ctrl.lastXTrackRect = null;
        }
      } else {
        ctrl.xTrack.style.display = "none";
        ctrl.lastXTrackRect = null;
      }
    }

    mutationObserver.takeRecords();

    if (keepAnimating || dirty) {
      rafId = win.requestAnimationFrame(frame);
    } else {
      lastFrameTime = 0;
    }
  };

  const requestUpdate = () => {
    if (disposed) return;
    dirty = true;
    if (rafId === null) {
      rafId = win.requestAnimationFrame(frame);
    }
  };

  const findScrollableAncestors = (target, limit = 6) => {
    const found = [];
    let node = target instanceof Element ? target : target?.parentElement;
    let depth = 0;
    while (node && node !== doc.body && node !== doc.documentElement && depth < 16) {
      if (controllers.has(node) || hasScrollableStyle(node, win)) {
        found.push(node);
        if (found.length >= limit) break;
      }
      node = node.parentElement;
      depth += 1;
    }
    return found;
  };

  const findHitControllerAndAction = (clientX, clientY, target) => {
    const targetEl = target instanceof Element ? target : null;
    const ordered = Array.from(controllers.values()).reverse();
    ordered.sort((a, b) => Number(b.inPopup) - Number(a.inPopup));

    for (let i = 0; i < ordered.length; i += 1) {
      const ctrl = ordered[i];
      const yRect = ctrl.lastYTrackRect;
      const xRect = ctrl.lastXTrackRect;
      const lmRect = ctrl.lastLandmarksRect;

      if (targetEl && !ctrl.el.contains(targetEl) && ctrl.el !== targetEl) {
        continue;
      }

      const interactive = targetEl?.closest(INTERACTIVE_SELECTOR) ?? null;
      const blockedByControl = Boolean(
        interactive && interactive !== ctrl.el && !interactive.contains(ctrl.el),
      );
      if (blockedByControl) {
        continue;
      }

      if (yRect && ctrl.ticks.length > 0 && clientX >= yRect.right - 18 && clientX <= yRect.right + 4) {
        let bestIdx = -1;
        let bestDist = TICK_HIT_TOLERANCE + 1;
        for (let t = 0; t < ctrl.ticks.length; t += 1) {
          const tickY = yRect.top + Math.max(2, Math.min(yRect.height - 2, ctrl.ticks[t].ratio * yRect.height));
          const dist = Math.abs(clientY - tickY);
          if (dist <= TICK_HIT_TOLERANCE && dist < bestDist) {
            bestDist = dist;
            bestIdx = t;
          }
        }
        if (bestIdx >= 0) {
          return { kind: "tick", ctrl, index: bestIdx };
        }
      }

      if (
        lmRect &&
        ctrl.landmarksWrap.getAttribute("data-open") === "true" &&
        clientX >= lmRect.left &&
        clientX <= lmRect.right + 4 &&
        clientY >= lmRect.top - LANDMARK_HIT_TOLERANCE &&
        clientY <= lmRect.bottom + LANDMARK_HIT_TOLERANCE
      ) {
        let bestIdx = -1;
        let bestDist = LANDMARK_HIT_TOLERANCE + 1;
        for (let l = 0; l < ctrl.landmarks.length; l += 1) {
          const lmY = lmRect.top + Math.max(4, Math.min(lmRect.height - 4, ctrl.landmarks[l].ratio * lmRect.height));
          const dist = Math.abs(clientY - lmY);
          if (dist <= LANDMARK_HIT_TOLERANCE && dist < bestDist) {
            bestDist = dist;
            bestIdx = l;
          }
        }
        if (bestIdx >= 0) {
          return { kind: "landmark", ctrl, index: bestIdx };
        }
      }

      if (
        yRect &&
        ctrl.lastY?.needed &&
        clientX >= yRect.left - 2 &&
        clientX <= yRect.right + EDGE_INSET &&
        clientY >= yRect.top &&
        clientY <= yRect.bottom
      ) {
        const pointerPos = clientY - yRect.top;
        const onThumb =
          pointerPos >= ctrl.lastY.offset - 4 &&
          pointerPos <= ctrl.lastY.offset + ctrl.lastY.renderedLength + 4;
        return { kind: onThumb ? "thumb" : "track", axis: "y", ctrl, pointerPos };
      }

      if (
        xRect &&
        ctrl.lastX?.needed &&
        clientX >= xRect.left &&
        clientX <= xRect.right &&
        clientY >= xRect.top - 2 &&
        clientY <= xRect.bottom + EDGE_INSET
      ) {
        const pointerPos = clientX - xRect.left;
        const onThumb =
          pointerPos >= ctrl.lastX.offset - 4 &&
          pointerPos <= ctrl.lastX.offset + ctrl.lastX.renderedLength + 4;
        return { kind: onThumb ? "thumb" : "track", axis: "x", ctrl, pointerPos };
      }
    }
    return null;
  };

  const onCapturePointerDown = (event) => {
    if (event.button !== 0 || isCoarseTouchOnly(win) || isForcedColors(win)) return;
    const hit = findHitControllerAndAction(event.clientX, event.clientY, event.target);
    if (!hit) return;

    event.preventDefault();
    event.stopPropagation();

    const { ctrl } = hit;
    if (hit.kind === "tick") {
      const current = ctrl.ticks[hit.index];
      if (!current) return;
      const p = providersByElement.get(ctrl.el);
      ctrl.markActivity("y");
      if (p?.onSelectSearchTick) {
        p.onSelectSearchTick(current, hit.index);
      } else if (typeof current.targetTop === "number") {
        scrollTarget(ctrl.el, "y", current.targetTop, SEARCH_JUMP_MS);
      }
      return;
    }

    if (hit.kind === "landmark") {
      const current = ctrl.landmarks[hit.index];
      if (!current) return;
      const p = providersByElement.get(ctrl.el);
      ctrl.markActivity("y");
      if (p?.onSelectLandmark) {
        p.onSelectLandmark(current, hit.index);
      } else if (typeof current.targetTop === "number") {
        scrollTarget(ctrl.el, "y", current.targetTop, LANDMARK_JUMP_MS);
      }
      return;
    }

    const axis = hit.axis;
    const metrics = axis === "y" ? ctrl.lastY : ctrl.lastX;
    if (!metrics || !metrics.needed) return;

    if (hit.kind === "thumb") {
      cancelPendingScroll(ctrl.el);
      const startScroll = axis === "y" ? ctrl.readScrollTop() : ctrl.el.scrollLeft;
      activeDrag = {
        ctrl,
        axis,
        pointerId: event.pointerId,
        startClient: axis === "y" ? event.clientY : event.clientX,
        startScroll,
        maxScroll: metrics.maxScroll,
        maxTravel: metrics.maxTravel,
      };
      const trackEl = axis === "y" ? ctrl.yTrack : ctrl.xTrack;
      setAttrIfChanged(trackEl, "data-dragging", "true");
      ctrl.markActivity(axis);
      requestUpdate();
      return;
    }

    const direction = hit.pointerPos < metrics.offset ? -1 : 1;
    const pageStep =
      (axis === "y" ? ctrl.el.clientHeight : ctrl.el.clientWidth) * PAGE_SCROLL_RATIO;
    const currentScroll = axis === "y" ? ctrl.readScrollTop() : ctrl.el.scrollLeft;
    const target = currentScroll + direction * pageStep;
    ctrl.markActivity(axis);
    scrollTarget(ctrl.el, axis, target, PAGE_SCROLL_MS);
  };

  const onCaptureScroll = (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (isExcludedElement(target)) return;
    if (target === doc.documentElement || target === doc.body) {
      requestUpdate();
      return;
    }
    const ctrl = controllers.get(target) || (hasScrollableStyle(target, win) ? track(target) : null);
    if (ctrl) {
      ctrl.markActivity("both");
    }
    for (const other of controllers.values()) {
      if (other !== ctrl && target.contains(other.el)) {
        if (other.el.scrollWidth > other.el.clientWidth + OVERFLOW_EPSILON) {
          other.markActivity("x");
        }
      }
    }
    requestUpdate();
  };

  const onInputOrChange = (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    discoverAncestors(target);
    requestUpdate();
  };

  const updatePointerHover = (event) => {
    pointerX = event.clientX;
    pointerY = event.clientY;
    pointerButtons = event.buttons;

    if (activeDrag && event.pointerId === activeDrag.pointerId) {
      const { ctrl, axis } = activeDrag;
      const deltaPointer =
        (axis === "y" ? event.clientY : event.clientX) - activeDrag.startClient;
      if (activeDrag.maxTravel > 0) {
        const nextScroll = Math.max(
          0,
          Math.min(
            activeDrag.maxScroll,
            activeDrag.startScroll + (deltaPointer / activeDrag.maxTravel) * activeDrag.maxScroll,
          ),
        );
        if (axis === "y") {
          const provider = providersByElement.get(ctrl.el);
          if (provider?.scrollToOffset) {
            provider.scrollToOffset("y", nextScroll, 0);
          } else {
            ctrl.el.scrollTop = nextScroll;
          }
        } else {
          ctrl.el.scrollLeft = nextScroll;
        }
      }
      ctrl.markActivity(axis);
      requestUpdate();
      return;
    }

    if (isCoarseTouchOnly(win) || isForcedColors(win)) return;

    const nextPassthrough = pointerButtons !== 0 && !activeDrag;
    if (nextPassthrough !== passthroughMode) {
      passthroughMode = nextPassthrough;
      requestUpdate();
    }

    const target = event.target instanceof Element ? event.target : null;
    if (target) {
      const ancestors = findScrollableAncestors(target, 3);
      for (let i = 0; i < ancestors.length; i += 1) {
        if (!controllers.has(ancestors[i])) track(ancestors[i]);
      }
    }

    let changed = false;
    let nextHovered = null;
    let nextHoveredTick = null;
    let nextHoveredLandmark = null;

    for (const ctrl of controllers.values()) {
      const rect = ctrl.lastRect;
      const clip = ctrl.lastClip;
      if (!rect || !clip) continue;
      const visLeft = Math.max(rect.left, clip.left);
      const visRight = Math.min(rect.right, clip.right);
      const visTop = Math.max(rect.top, clip.top);
      const visBottom = Math.min(rect.bottom, clip.bottom);

      const belongsToCtrl = !target || ctrl.el.contains(target) || ctrl.el === target;

      const inYZone =
        belongsToCtrl &&
        ctrl.lastYTrackRect !== null &&
        pointerX >= visRight - HOVER_PROXIMITY &&
        pointerX <= visRight + 2 &&
        pointerY >= visTop &&
        pointerY <= visBottom;

      const hasLandmarks = ctrl.landmarks.length >= 2;
      const inRailZone =
        belongsToCtrl &&
        hasLandmarks &&
        ctrl.lastYTrackRect !== null &&
        pointerX >= visRight - LANDMARK_OFFSET_EDGE - 30 &&
        pointerX <= visRight + 2 &&
        pointerY >= visTop &&
        pointerY <= visBottom &&
        (ctrl.yHovered || ctrl.railHovered);

      const xRect = ctrl.lastXTrackRect;
      const inXZone =
        belongsToCtrl &&
        xRect !== null &&
        pointerX >= visLeft &&
        pointerX <= visRight &&
        pointerY >= xRect.top - (HOVER_PROXIMITY - TRACK_THICKNESS) &&
        pointerY <= xRect.bottom + 4;

      if (ctrl.yHovered !== inYZone) {
        ctrl.yHovered = inYZone;
        changed = true;
      }
      if (ctrl.railHovered !== inRailZone) {
        ctrl.railHovered = inRailZone;
        changed = true;
      }
      if (ctrl.xHovered !== inXZone) {
        ctrl.xHovered = inXZone;
        changed = true;
      }

      if (inYZone || inRailZone || inXZone) {
        nextHovered = ctrl;
      }

      if (inYZone && ctrl.ticks.length > 0 && ctrl.lastYTrackRect && !passthroughMode) {
        const yRect = ctrl.lastYTrackRect;
        let bestIdx = -1;
        let bestDist = TICK_HIT_TOLERANCE + 1;
        for (let i = 0; i < ctrl.ticks.length; i += 1) {
          const tickY = yRect.top + Math.max(2, Math.min(yRect.height - 2, ctrl.ticks[i].ratio * yRect.height));
          const dist = Math.abs(pointerY - tickY);
          if (dist <= TICK_HIT_TOLERANCE && dist < bestDist) {
            bestDist = dist;
            bestIdx = i;
          }
        }
        for (let i = 0; i < ctrl.tickButtons.length; i += 1) {
          setAttrIfChanged(ctrl.tickButtons[i], "data-hovered", i === bestIdx ? "true" : "false");
        }
        if (bestIdx >= 0) {
          nextHoveredTick = { ctrl, index: bestIdx };
        }
      } else {
        for (let i = 0; i < ctrl.tickButtons.length; i += 1) {
          setAttrIfChanged(ctrl.tickButtons[i], "data-hovered", "false");
        }
      }

      if (
        !nextHoveredTick &&
        (inYZone || inRailZone) &&
        ctrl.lastLandmarksRect &&
        ctrl.landmarks.length >= 2 &&
        pointerX >= ctrl.lastLandmarksRect.left &&
        pointerX <= ctrl.lastLandmarksRect.right + 4 &&
        !passthroughMode
      ) {
        const lmRect = ctrl.lastLandmarksRect;
        let bestIdx = -1;
        let bestDist = LANDMARK_HIT_TOLERANCE + 1;
        for (let i = 0; i < ctrl.landmarks.length; i += 1) {
          const lmY = lmRect.top + Math.max(4, Math.min(lmRect.height - 4, ctrl.landmarks[i].ratio * lmRect.height));
          const dist = Math.abs(pointerY - lmY);
          if (dist <= LANDMARK_HIT_TOLERANCE && dist < bestDist) {
            bestDist = dist;
            bestIdx = i;
          }
        }
        if (bestIdx >= 0) {
          nextHoveredLandmark = { ctrl, index: bestIdx };
        }
      }
    }

    hoveredController = nextHovered;
    hoveredTick = nextHoveredTick;
    hoveredLandmark = nextHoveredLandmark;

    if (hoveredTick) {
      const { ctrl, index } = hoveredTick;
      const tick = ctrl.ticks[index];
      const yRect = ctrl.lastYTrackRect;
      if (tick && yRect) {
        const tickY = yRect.top + Math.max(2, Math.min(yRect.height - 2, tick.ratio * yRect.height));
        setCardContent(
          { kind: "search", before: tick.before, match: tick.match, after: tick.after },
          yRect.right + EDGE_INSET,
          tickY,
        );
      }
    } else if (hoveredLandmark) {
      const { ctrl, index } = hoveredLandmark;
      const item = ctrl.landmarks[index];
      const lmRect = ctrl.lastLandmarksRect;
      const yRect = ctrl.lastYTrackRect;
      if (item && lmRect && yRect) {
        const lmY = lmRect.top + Math.max(4, Math.min(lmRect.height - 4, item.ratio * lmRect.height));
        setCardContent(
          { kind: "landmark", primary: item.primary, secondary: item.secondary },
          yRect.right + EDGE_INSET,
          lmY,
        );
      }
    } else {
      hideCard();
    }

    if (changed || (nextHovered && (nextHovered.yHovered || nextHovered.railHovered))) {
      requestUpdate();
    }
  };

  const endActiveDrag = (event) => {
    if (passthroughMode) {
      passthroughMode = false;
      requestUpdate();
    }
    if (!activeDrag) return;
    if (event && typeof event.pointerId === "number" && event.pointerId !== activeDrag.pointerId) {
      return;
    }
    const { ctrl, axis } = activeDrag;
    const trackEl = axis === "y" ? ctrl.yTrack : ctrl.xTrack;
    setAttrIfChanged(trackEl, "data-dragging", "false");
    activeDrag = null;
    hidePill();
    ctrl.markActivity(axis);
    requestUpdate();
  };

  const onPointerLeaveWindow = () => {
    pointerX = -9999;
    pointerY = -9999;
    passthroughMode = false;
    hoveredTick = null;
    hoveredLandmark = null;
    hoveredController = null;
    for (const ctrl of controllers.values()) {
      ctrl.yHovered = false;
      ctrl.xHovered = false;
      ctrl.railHovered = false;
    }
    hideCard();
    requestUpdate();
  };

  const onWheelPassive = (event) => {
    const ancestors = findScrollableAncestors(event.target, 3);
    for (let i = 0; i < ancestors.length; i += 1) {
      const ctrl = track(ancestors[i]);
      if (ctrl) ctrl.markActivity("both");
    }
  };

  const onFocusIn = (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (hasScrollableStyle(target, win)) {
      track(target);
      requestUpdate();
    }
  };

  const onResize = () => {
    discoverInSubtree(doc.body);
    remeasureMode();
  };
  const onFocus = () => remeasureMode();
  const onVisibility = () => {
    if (doc.visibilityState === "visible") remeasureMode();
  };
  const onForceModeEvent = (event) => {
    const next = event?.detail?.mode;
    if (next === "classic" || next === "overlay") {
      mode = next;
      applyModeToAll();
    } else if (next === "auto") {
      mode = measureScrollbarMode(doc);
      applyModeToAll();
    }
  };

  const onBlur = () => {
    endActiveDrag();
    onPointerLeaveWindow();
  };

  doc.addEventListener("pointerdown", onCapturePointerDown, { capture: true });
  doc.addEventListener("scroll", onCaptureScroll, { capture: true, passive: true });
  doc.addEventListener("input", onInputOrChange, { capture: true, passive: true });
  doc.addEventListener("change", onInputOrChange, { capture: true, passive: true });
  win.addEventListener("pointermove", updatePointerHover, { passive: true });
  win.addEventListener("pointerup", endActiveDrag, { passive: true });
  win.addEventListener("pointercancel", endActiveDrag, { passive: true });
  doc.addEventListener("wheel", onWheelPassive, { passive: true });
  doc.addEventListener("focusin", onFocusIn, { passive: true });
  win.addEventListener("blur", onBlur);
  doc.documentElement.addEventListener("pointerleave", onPointerLeaveWindow);
  win.addEventListener("resize", onResize, { passive: true });
  win.addEventListener("focus", onFocus, { passive: true });
  doc.addEventListener("visibilitychange", onVisibility);
  win.addEventListener("xtwork:scrollbar-mode", onForceModeEvent);

  mutationObserver.observe(doc.body, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["class", "style", "hidden", "data-xtwork-bottom-inset"],
  });

  const coordinator = {
    refCount: 1,
    track,
    untrack,
    requestUpdate,
    getMode: () => mode,
    remeasureMode,
    release() {
      coordinator.refCount -= 1;
      if (coordinator.refCount > 0 || disposed) return;
      disposed = true;
      coordinatorsByDocument.delete(doc);
      if (rafId !== null) win.cancelAnimationFrame(rafId);
      mutationObserver.disconnect();
      resizeObserver.disconnect();
      doc.removeEventListener("pointerdown", onCapturePointerDown, { capture: true });
      doc.removeEventListener("scroll", onCaptureScroll, { capture: true });
      doc.removeEventListener("input", onInputOrChange, { capture: true });
      doc.removeEventListener("change", onInputOrChange, { capture: true });
      win.removeEventListener("pointermove", updatePointerHover);
      win.removeEventListener("pointerup", endActiveDrag);
      win.removeEventListener("pointercancel", endActiveDrag);
      doc.removeEventListener("wheel", onWheelPassive);
      doc.removeEventListener("focusin", onFocusIn);
      win.removeEventListener("blur", onBlur);
      doc.documentElement.removeEventListener("pointerleave", onPointerLeaveWindow);
      win.removeEventListener("resize", onResize);
      win.removeEventListener("focus", onFocus);
      doc.removeEventListener("visibilitychange", onVisibility);
      win.removeEventListener("xtwork:scrollbar-mode", onForceModeEvent);
      for (const el of Array.from(controllers.keys())) {
        untrack(el);
      }
      mainHost.remove();
      popupHost.remove();
      doc.documentElement.removeAttribute("data-xtwork-scrollbar-mode");
    },
  };

  coordinatorsByDocument.set(doc, coordinator);
  applyModeToAll();
  discoverInSubtree(doc.body);
  requestUpdate();

  return () => coordinator.release();
}
