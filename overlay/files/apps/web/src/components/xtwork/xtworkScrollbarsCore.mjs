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
  const probe = doc.createElement("div");
  probe.setAttribute("data-xtwork-scroll-probe", "true");
  probe.setAttribute("aria-hidden", "true");
  probe.style.cssText =
    "position:fixed;top:-9999px;left:-9999px;width:100px;height:100px;overflow:scroll;visibility:hidden;pointer-events:none;border:0;padding:0;margin:0;box-sizing:content-box;scrollbar-width:auto;scrollbar-gutter:auto;";
  root.appendChild(probe);
  const width = probe.offsetWidth - probe.clientWidth;
  probe.remove();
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

function isScrollableElement(el, win) {
  if (isExcludedElement(el)) return false;
  if (el === el.ownerDocument.documentElement || el === el.ownerDocument.body) return false;
  const style = win.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden") return false;
  const canY =
    isScrollableOverflowValue(style.overflowY) &&
    el.scrollHeight > el.clientHeight + OVERFLOW_EPSILON;
  const canX =
    isScrollableOverflowValue(style.overflowX) &&
    el.scrollWidth > el.clientWidth + OVERFLOW_EPSILON;
  return canY || canX;
}

function hasScrollableStyle(el, win) {
  if (isExcludedElement(el)) return false;
  if (el === el.ownerDocument.documentElement || el === el.ownerDocument.body) return false;
  const style = win.getComputedStyle(el);
  return (
    isScrollableOverflowValue(style.overflowY) ||
    isScrollableOverflowValue(style.overflowX) ||
    el.tagName === "TEXTAREA"
  );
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

function autoResolveGroupLabel(el) {
  const markers = el.querySelectorAll("[data-xtwork-scroll-group]");
  if (markers.length === 0) return null;
  const elRect = el.getBoundingClientRect();
  const probeY = elRect.top + 36;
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
  const max = axis === "x" ? Math.max(0, el.scrollWidth - el.clientWidth) : Math.max(0, el.scrollHeight - el.clientHeight);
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
    doc.documentElement.setAttribute("data-xtwork-scrollbar-mode", mode);
    for (const ctrl of controllers.values()) {
      ctrl.yTrack.setAttribute("data-mode", mode);
      ctrl.xTrack.setAttribute("data-mode", mode);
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
      cardEl.setAttribute("data-open", "false");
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
    cardEl.setAttribute("data-open", "true");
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
    cardEl.setAttribute("data-open", "false");
  };

  const updatePill = (label, anchorRight, centerY) => {
    if (!label) {
      pillEl.setAttribute("data-open", "false");
      return;
    }
    pillEl.textContent = label;
    pillEl.setAttribute("data-open", "true");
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
    pillEl.setAttribute("data-open", "false");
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
    track.setAttribute("data-interactive", "false");
    track.setAttribute("data-passthrough", "false");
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

  const isUnderInteractiveElement = (clientX, clientY, trackEl) => {
    const stack = doc.elementsFromPoint(clientX, clientY);
    for (let i = 0; i < stack.length; i += 1) {
      const node = stack[i];
      if (node === trackEl || trackEl.contains(node) || node.closest('[data-xtwork-scroll-host="true"]')) {
        continue;
      }
      if (node.closest(INTERACTIVE_SELECTOR)) {
        return true;
      }
      return false;
    }
    return false;
  };

  const attachTrackEvents = (ctrl, axis) => {
    const track = axis === "y" ? ctrl.yTrack : ctrl.xTrack;
    const hit = axis === "y" ? ctrl.yHit : ctrl.xHit;

    hit.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || isCoarseTouchOnly(win) || isForcedColors(win)) return;
      const metrics = axis === "y" ? ctrl.lastY : ctrl.lastX;
      if (!metrics || !metrics.needed) return;
      const rect = track.getBoundingClientRect();
      const pointerPos = axis === "y" ? event.clientY - rect.top : event.clientX - rect.left;
      const onThumb =
        pointerPos >= metrics.offset - 4 &&
        pointerPos <= metrics.offset + metrics.renderedLength + 4;

      if (!onThumb && isUnderInteractiveElement(event.clientX, event.clientY, track)) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();

      if (onThumb) {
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
          hit,
        };
        track.setAttribute("data-dragging", "true");
        ctrl.markActivity(axis);
        try {
          hit.setPointerCapture(event.pointerId);
        } catch {}
        requestUpdate();
        return;
      }

      const direction = pointerPos < metrics.offset ? -1 : 1;
      const pageStep =
        (axis === "y" ? ctrl.el.clientHeight : ctrl.el.clientWidth) * PAGE_SCROLL_RATIO;
      const currentScroll = axis === "y" ? ctrl.readScrollTop() : ctrl.el.scrollLeft;
      const target = currentScroll + direction * pageStep;
      ctrl.markActivity(axis);
      scrollTarget(ctrl.el, axis, target, PAGE_SCROLL_MS);
    });

    hit.addEventListener("pointermove", (event) => {
      if (!activeDrag || activeDrag.ctrl !== ctrl || activeDrag.axis !== axis) return;
      if (event.pointerId !== activeDrag.pointerId) return;
      const deltaPointer =
        (axis === "y" ? event.clientY : event.clientX) - activeDrag.startClient;
      if (activeDrag.maxTravel <= 0) return;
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
      ctrl.markActivity(axis);
      requestUpdate();
    });

    const endDrag = (event) => {
      if (!activeDrag || activeDrag.ctrl !== ctrl || activeDrag.axis !== axis) return;
      if (event.pointerId !== activeDrag.pointerId) return;
      try {
        if (hit.hasPointerCapture(event.pointerId)) {
          hit.releasePointerCapture(event.pointerId);
        }
      } catch {}
      track.setAttribute("data-dragging", "false");
      activeDrag = null;
      hidePill();
      ctrl.markActivity(axis);
      requestUpdate();
    };

    hit.addEventListener("pointerup", endDrag);
    hit.addEventListener("pointercancel", endDrag);
    hit.addEventListener("lostpointercapture", endDrag);
  };

  const createController = (el) => {
    const inPopup = Boolean(el.closest(POPUP_SELECTOR));
    const host = inPopup ? popupHost : mainHost;
    const y = createTrackElements("y");
    const x = createTrackElements("x");
    const landmarksWrap = doc.createElement("div");
    landmarksWrap.className = "xtwork-sb-landmarks";
    landmarksWrap.setAttribute("data-open", "false");
    landmarksWrap.setAttribute("data-passthrough", "false");
    landmarksWrap.style.display = "none";

    host.appendChild(y.track);
    host.appendChild(x.track);
    host.appendChild(landmarksWrap);

    el.setAttribute("data-xtwork-scroll", "managed");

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

    attachTrackEvents(ctrl, "y");
    attachTrackEvents(ctrl, "x");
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
  "SVG",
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
  "SCRIPT",
  "STYLE",
  "LINK",
  "META",
]);

  const discoverAncestors = (node) => {
    let cur = node instanceof Element ? node : node?.parentElement;
    let depth = 0;
    while (cur && cur !== doc.body && cur !== doc.documentElement && depth < 6) {
      if (!controllers.has(cur) && isScrollableElement(cur, win)) {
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
      if (providersByElement.has(node)) {
        track(node);
        return;
      }
      if (
        node.scrollHeight > node.clientHeight + OVERFLOW_EPSILON ||
        node.scrollWidth > node.clientWidth + OVERFLOW_EPSILON
      ) {
        if (isScrollableElement(node, win)) {
          track(node);
        }
      }
    };
    check(root);
    const walker = doc.createTreeWalker(root, win.NodeFilter.SHOW_ELEMENT);
    let current = walker.nextNode();
    let visited = 0;
    while (current && visited < 4000) {
      visited += 1;
      if (!SKIP_SCAN_TAGS.has(current.tagName)) {
        check(current);
      }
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
      if (m.type === "childList") {
        if (m.target instanceof Element && !m.target.closest('[data-xtwork-scroll-host="true"]')) {
          discoverAncestors(m.target);
        }
        for (let j = 0; j < m.addedNodes.length; j += 1) {
          const added = m.addedNodes[j];
          if (added instanceof Element && !added.closest('[data-xtwork-scroll-host="true"]')) {
            discoverInSubtree(added);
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
        if (t) btn.style.top = `${Math.max(2, Math.min(trackHeight - 2, t.ratio * trackHeight))}px`;
      }
      return;
    }
    ctrl.renderedTickSignature = signature;
    ctrl.yTicksWrap.replaceChildren();
    ctrl.tickButtons = [];
    for (let i = 0; i < ticks.length; i += 1) {
      const tick = ticks[i];
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.tabIndex = -1;
      btn.className = "xtwork-sb-tick";
      btn.setAttribute("aria-hidden", "true");
      btn.setAttribute("data-active", tick.active ? "true" : "false");
      btn.setAttribute("data-hovered", "false");
      btn.style.top = `${Math.max(2, Math.min(trackHeight - 2, tick.ratio * trackHeight))}px`;
      const idx = i;
      btn.addEventListener("pointerenter", () => {
        if (isCoarseTouchOnly(win) || passthroughMode) return;
        hoveredTick = { ctrl, index: idx };
        btn.setAttribute("data-hovered", "true");
        const rect = btn.getBoundingClientRect();
        const rightEdge = ctrl.lastClip ? Math.min(ctrl.lastRect.right, ctrl.lastClip.right) : rect.right;
        const current = ctrl.ticks[idx];
        if (current) {
          setCardContent(
            { kind: "search", before: current.before, match: current.match, after: current.after },
            rightEdge,
            rect.top + rect.height / 2,
          );
        }
      });
      btn.addEventListener("pointerleave", () => {
        btn.setAttribute("data-hovered", "false");
        if (hoveredTick?.ctrl === ctrl && hoveredTick.index === idx) {
          hoveredTick = null;
          hideCard();
        }
      });
      btn.addEventListener("pointerdown", (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      btn.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        const current = ctrl.ticks[idx];
        if (!current) return;
        const p = providersByElement.get(ctrl.el);
        ctrl.markActivity("y");
        if (p?.onSelectSearchTick) {
          p.onSelectSearchTick(current, idx);
        } else if (typeof current.targetTop === "number") {
          scrollTarget(ctrl.el, "y", current.targetTop, SEARCH_JUMP_MS);
        }
      });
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
      ctrl.landmarksWrap.setAttribute("data-open", "false");
      return;
    }

    ctrl.landmarksWrap.style.display = "block";
    ctrl.landmarksWrap.style.transform = `translate3d(${Math.round(rightEdge - LANDMARK_OFFSET_EDGE - 30)}px, ${Math.round(trackTop)}px, 0)`;
    ctrl.landmarksWrap.style.height = `${Math.round(trackHeight)}px`;
    ctrl.landmarksWrap.setAttribute("data-open", railOpen ? "true" : "false");
    ctrl.landmarksWrap.setAttribute("data-passthrough", passthroughMode ? "true" : "false");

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
        const btn = doc.createElement("button");
        btn.type = "button";
        btn.tabIndex = -1;
        btn.className = "xtwork-sb-landmark";
        btn.setAttribute("aria-hidden", "true");
        btn.style.setProperty("--xtwork-lm-delay", `${Math.round((i / denom) * LANDMARK_STAGGER_MS)}ms`);
        btn.style.top = `${Math.max(4, Math.min(trackHeight - 4, item.ratio * trackHeight))}px`;
        const idx = i;
        btn.addEventListener("pointerenter", () => {
          if (isCoarseTouchOnly(win) || passthroughMode) return;
          hoveredLandmark = { ctrl, index: idx };
          btn.setAttribute("data-hovered", "true");
          const rect = btn.getBoundingClientRect();
          const current = ctrl.landmarks[idx];
          if (current) {
            setCardContent(
              { kind: "landmark", primary: current.primary, secondary: current.secondary },
              rightEdge,
              rect.top + rect.height / 2,
            );
          }
          requestUpdate();
        });
        btn.addEventListener("pointerleave", () => {
          btn.setAttribute("data-hovered", "false");
          if (hoveredLandmark?.ctrl === ctrl && hoveredLandmark.index === idx) {
            hoveredLandmark = null;
            hideCard();
          }
          requestUpdate();
        });
        btn.addEventListener("pointerdown", (event) => {
          event.preventDefault();
          event.stopPropagation();
        });
        btn.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          const current = ctrl.landmarks[idx];
          if (!current) return;
          const p = providersByElement.get(ctrl.el);
          ctrl.markActivity("y");
          if (p?.onSelectLandmark) {
            p.onSelectLandmark(current, idx);
          } else if (typeof current.targetTop === "number") {
            scrollTarget(ctrl.el, "y", current.targetTop, LANDMARK_JUMP_MS);
          }
        });
        ctrl.landmarksWrap.appendChild(btn);
        ctrl.landmarkButtons.push(btn);
      }
    }

    for (let i = 0; i < ctrl.landmarkButtons.length; i += 1) {
      const btn = ctrl.landmarkButtons[i];
      const item = landmarks[i];
      if (!item) continue;
      const notchY = Math.max(4, Math.min(trackHeight - 4, item.ratio * trackHeight));
      btn.style.top = `${notchY}px`;
      btn.setAttribute("data-active", i === activeIndex ? "true" : "false");
      if (railOpen && (ctrl.yHovered || ctrl.railHovered) && pointerY > -9000) {
        const w = computeLandmarkWidth(pointerY - (trackTop + notchY));
        btn.style.setProperty("--xtwork-lm-w", `${w.toFixed(2)}px`);
      } else {
        btn.style.setProperty("--xtwork-lm-w", "8px");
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
        ctrl.el.removeAttribute("data-xtwork-overflow-y");
        ctrl.el.removeAttribute("data-xtwork-overflow-x");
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

      if (hasY) ctrl.el.setAttribute("data-xtwork-overflow-y", "true");
      else ctrl.el.removeAttribute("data-xtwork-overflow-y");
      if (hasX) ctrl.el.setAttribute("data-xtwork-overflow-x", "true");
      else ctrl.el.removeAttribute("data-xtwork-overflow-x");

      if (ctrl.el.getAttribute("data-slot") === "scroll-area-viewport") {
        const yStart = Math.max(0, scrollTop);
        const yEnd = Math.max(0, scrollHeight - clientHeight - scrollTop);
        const xStart = Math.max(0, scrollLeft);
        const xEnd = Math.max(0, scrollWidth - clientWidth - scrollLeft);
        ctrl.el.style.setProperty("--scroll-area-overflow-y-start", `${Math.round(yStart)}px`);
        ctrl.el.style.setProperty("--scroll-area-overflow-y-end", `${Math.round(yEnd)}px`);
        ctrl.el.style.setProperty("--scroll-area-overflow-x-start", `${Math.round(xStart)}px`);
        ctrl.el.style.setProperty("--scroll-area-overflow-x-end", `${Math.round(xEnd)}px`);
        if (hasX) ctrl.el.setAttribute("data-has-overflow-x", "");
        else ctrl.el.removeAttribute("data-has-overflow-x");
        if (hasY) ctrl.el.setAttribute("data-has-overflow-y", "");
        else ctrl.el.removeAttribute("data-has-overflow-y");
        if (ctrl.el.hasAttribute("data-auto-tab")) {
          if (hasX || hasY) ctrl.el.setAttribute("tabindex", "0");
          else ctrl.el.removeAttribute("tabindex");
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

          const draggingY = activeDrag?.ctrl === ctrl && activeDrag.axis === "y";
          const visible = mode === "classic" || ctrl.yActive || ctrl.yHovered || draggingY || ctrl.ticks.length > 0;
          ctrl.yTrack.style.display = "block";
          ctrl.yTrack.style.transform = `translate3d(${Math.round(trackLeft)}px, ${Math.round(trackTop)}px, 0)`;
          ctrl.yTrack.style.width = `${TRACK_THICKNESS}px`;
          ctrl.yTrack.style.height = `${Math.round(trackHeight)}px`;
          ctrl.yTrack.setAttribute("data-visible", visible ? "true" : "false");
          ctrl.yTrack.setAttribute("data-active", ctrl.yActive ? "true" : "false");
          ctrl.yTrack.setAttribute("data-hovered", ctrl.yHovered ? "true" : "false");
          ctrl.yTrack.setAttribute("data-dragging", draggingY ? "true" : "false");
          ctrl.yTrack.setAttribute("data-interactive", visible ? "true" : "false");
          ctrl.yTrack.setAttribute("data-passthrough", passthroughMode ? "true" : "false");

          ctrl.yThumb.style.height = `${nextLen.toFixed(2)}px`;
          ctrl.yThumb.style.transform = `translate3d(0, ${offset.toFixed(2)}px, 0)`;

          syncSearchTicks(ctrl, trackHeight);
          syncLandmarks(ctrl, trackTop, trackHeight, visRight, scrollTop, Math.max(1, visHeight));

          if (draggingY) {
            const provider = providersByElement.get(ctrl.el);
            const label = provider?.getGroupLabel
              ? provider.getGroupLabel(scrollTop, clientHeight, scrollHeight)
              : ctrl.el.getAttribute("data-xtwork-scroll-groups") === "auto"
                ? autoResolveGroupLabel(ctrl.el)
                : null;
            updatePill(label, visRight, trackTop + offset + nextLen / 2);
          }
        } else {
          ctrl.yTrack.style.display = "none";
          ctrl.landmarksWrap.style.display = "none";
        }
      } else {
        ctrl.yTrack.style.display = "none";
        ctrl.landmarksWrap.style.display = "none";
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

          const draggingX = activeDrag?.ctrl === ctrl && activeDrag.axis === "x";
          const visible =
            mode === "classic" || ctrl.xActive || ctrl.xHovered || draggingX || stickyGeom.sticky;
          ctrl.xTrack.style.display = "block";
          ctrl.xTrack.style.transform = `translate3d(${Math.round(trackLeft)}px, ${Math.round(stickyGeom.top)}px, 0)`;
          ctrl.xTrack.style.width = `${Math.round(trackWidth)}px`;
          ctrl.xTrack.style.height = `${TRACK_THICKNESS}px`;
          ctrl.xTrack.setAttribute("data-sticky", stickyGeom.sticky ? "true" : "false");
          ctrl.xTrack.setAttribute("data-visible", visible ? "true" : "false");
          ctrl.xTrack.setAttribute("data-active", ctrl.xActive ? "true" : "false");
          ctrl.xTrack.setAttribute("data-hovered", ctrl.xHovered ? "true" : "false");
          ctrl.xTrack.setAttribute("data-dragging", draggingX ? "true" : "false");
          ctrl.xTrack.setAttribute("data-interactive", visible ? "true" : "false");
          ctrl.xTrack.setAttribute("data-passthrough", passthroughMode ? "true" : "false");

          ctrl.xThumb.style.width = `${nextLen.toFixed(2)}px`;
          ctrl.xThumb.style.transform = `translate3d(${offset.toFixed(2)}px, 0, 0)`;
        } else {
          ctrl.xTrack.style.display = "none";
        }
      } else {
        ctrl.xTrack.style.display = "none";
      }
    }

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
      if (controllers.has(node) || isScrollableElement(node, win)) {
        found.push(node);
        if (found.length >= limit) break;
      }
      node = node.parentElement;
      depth += 1;
    }
    return found;
  };

  const onCaptureScroll = (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (isExcludedElement(target)) return;
    if (target === doc.documentElement || target === doc.body) {
      requestUpdate();
      return;
    }
    const ctrl = controllers.get(target) || (isScrollableElement(target, win) ? track(target) : null);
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

  const updatePointerHover = (event) => {
    pointerX = event.clientX;
    pointerY = event.clientY;
    pointerButtons = event.buttons;

    if (isCoarseTouchOnly(win) || isForcedColors(win)) return;

    const nextPassthrough = pointerButtons !== 0 && !activeDrag;
    if (nextPassthrough !== passthroughMode) {
      passthroughMode = nextPassthrough;
      requestUpdate();
    }
    if (activeDrag) return;

    const target = event.target instanceof Element ? event.target : null;
    if (target && !target.closest('[data-xtwork-scroll-host="true"]')) {
      const ancestors = findScrollableAncestors(target, 3);
      for (let i = 0; i < ancestors.length; i += 1) {
        if (!controllers.has(ancestors[i])) track(ancestors[i]);
      }
    }

    let changed = false;
    let nextHovered = null;
    const onOverlayTarget = target?.closest('[data-xtwork-scroll-host="true"]');

    for (const ctrl of controllers.values()) {
      const rect = ctrl.lastRect;
      const clip = ctrl.lastClip;
      if (!rect || !clip) continue;
      const visLeft = Math.max(rect.left, clip.left);
      const visRight = Math.min(rect.right, clip.right);
      const visTop = Math.max(rect.top, clip.top);
      const visBottom = Math.min(rect.bottom, clip.bottom);

      const belongsToCtrl =
        !target ||
        ctrl.el.contains(target) ||
        ctrl.yTrack.contains(target) ||
        ctrl.xTrack.contains(target) ||
        ctrl.landmarksWrap.contains(target) ||
        Boolean(onOverlayTarget);

      const inYZone =
        belongsToCtrl &&
        ctrl.yTrack.style.display !== "none" &&
        pointerX >= visRight - HOVER_PROXIMITY &&
        pointerX <= visRight + 2 &&
        pointerY >= visTop &&
        pointerY <= visBottom;

      const hasLandmarks = ctrl.landmarks.length >= 2;
      const inRailZone =
        belongsToCtrl &&
        hasLandmarks &&
        ctrl.yTrack.style.display !== "none" &&
        pointerX >= visRight - LANDMARK_OFFSET_EDGE - 30 &&
        pointerX <= visRight + 2 &&
        pointerY >= visTop &&
        pointerY <= visBottom &&
        (ctrl.yHovered || ctrl.railHovered || ctrl.landmarksWrap.contains(target));

      const xTrackRect =
        ctrl.xTrack.style.display !== "none" ? ctrl.xTrack.getBoundingClientRect() : null;
      const inXZone =
        belongsToCtrl &&
        xTrackRect !== null &&
        pointerX >= visLeft &&
        pointerX <= visRight &&
        pointerY >= xTrackRect.top - (HOVER_PROXIMITY - TRACK_THICKNESS) &&
        pointerY <= xTrackRect.bottom + 4;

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
    }

    if (nextHovered !== hoveredController) {
      hoveredController = nextHovered;
      if (!hoveredController && !hoveredTick && !hoveredLandmark) {
        hideCard();
      }
    }

    if (nextHovered && nextHovered.yHovered && nextHovered.ticks.length > 0 && !hoveredTick) {
      const yRect = nextHovered.yTrack.getBoundingClientRect();
      let bestIdx = -1;
      let bestDist = TICK_HIT_TOLERANCE + 1;
      for (let i = 0; i < nextHovered.tickButtons.length; i += 1) {
        const b = nextHovered.tickButtons[i].getBoundingClientRect();
        const dist = Math.abs(pointerY - (b.top + b.height / 2));
        if (dist <= TICK_HIT_TOLERANCE && dist < bestDist) {
          bestDist = dist;
          bestIdx = i;
        }
      }
      for (let i = 0; i < nextHovered.tickButtons.length; i += 1) {
        nextHovered.tickButtons[i].setAttribute("data-hovered", i === bestIdx ? "true" : "false");
      }
      if (bestIdx >= 0) {
        const tick = nextHovered.ticks[bestIdx];
        const b = nextHovered.tickButtons[bestIdx].getBoundingClientRect();
        setCardContent(
          { kind: "search", before: tick.before, match: tick.match, after: tick.after },
          yRect.right + EDGE_INSET,
          b.top + b.height / 2,
        );
      } else if (!hoveredLandmark) {
        hideCard();
      }
    }

    if (changed || (nextHovered && (nextHovered.yHovered || nextHovered.railHovered))) {
      requestUpdate();
    }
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

  const onPointerUpGlobal = () => {
    if (passthroughMode) {
      passthroughMode = false;
      requestUpdate();
    }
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
    if (hasScrollableStyle(target, win) && isScrollableElement(target, win)) {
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

  doc.addEventListener("scroll", onCaptureScroll, { capture: true, passive: true });
  doc.addEventListener("pointermove", updatePointerHover, { passive: true });
  doc.addEventListener("pointerup", onPointerUpGlobal, { passive: true });
  doc.addEventListener("wheel", onWheelPassive, { passive: true });
  doc.addEventListener("focusin", onFocusIn, { passive: true });
  win.addEventListener("blur", onPointerLeaveWindow);
  doc.documentElement.addEventListener("pointerleave", onPointerLeaveWindow);
  win.addEventListener("resize", onResize, { passive: true });
  win.addEventListener("focus", onFocus, { passive: true });
  doc.addEventListener("visibilitychange", onVisibility);
  win.addEventListener("xtwork:scrollbar-mode", onForceModeEvent);

  mutationObserver.observe(doc.body, {
    childList: true,
    subtree: true,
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
      doc.removeEventListener("scroll", onCaptureScroll, { capture: true });
      doc.removeEventListener("pointermove", updatePointerHover);
      doc.removeEventListener("pointerup", onPointerUpGlobal);
      doc.removeEventListener("wheel", onWheelPassive);
      doc.removeEventListener("focusin", onFocusIn);
      win.removeEventListener("blur", onPointerLeaveWindow);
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
