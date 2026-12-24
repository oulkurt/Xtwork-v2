export interface BadgeMotionOptions {
  readonly standalone?: boolean | undefined;
  readonly draggable?: boolean | undefined;
  readonly onSensingChange?: ((sensing: boolean) => void) | undefined;
}

function distToRect(px: number, py: number, rect: DOMRect): number {
  const dx = px < rect.left ? rect.left - px : px > rect.right ? px - rect.right : 0;
  const dy = py < rect.top ? rect.top - py : py > rect.bottom ? py - rect.bottom : 0;
  return Math.hypot(dx, dy);
}

function rectToRectDist(
  left: number,
  top: number,
  right: number,
  bottom: number,
  rect: DOMRect,
): number {
  const dx = right < rect.left ? rect.left - right : left > rect.right ? left - rect.right : 0;
  const dy = bottom < rect.top ? rect.top - bottom : top > rect.bottom ? top - rect.bottom : 0;
  return Math.hypot(dx, dy);
}

export function attachBadgeMotion(
  card: HTMLButtonElement,
  verify: () => void,
  options?: BadgeMotionOptions,
) {
  const [back, front] = card.querySelectorAll<SVGPathElement>("path[id]");
  const tray = card.closest<HTMLElement>(".xt-badge-tray");
  const standalone = options?.standalone === true;
  const draggable = options?.draggable !== false;
  const form = standalone ? null : card.form;
  if (!back || !front || !tray || (!standalone && !form)) return;
  const motion = typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-reduced-motion: reduce)")
    : undefined;
  const spring = () => ({ position: 0, velocity: 0, target: 0 });
  const x = spring();
  const y = spring();
  const tilt = spring();
  const ribbonX = spring();
  const ribbonY = spring();
  const springs = [x, y, tilt, ribbonX, ribbonY];

  const paint = () => {
    const dx = ribbonX.position;
    const dy = ribbonY.position;
    const join = (-52 + dx) + " " + (56 + dy);
    back.setAttribute("d", "M" + join + " C " + (-12 + dx) + " " + (68 + dy) + " -34 -38 0 -13");
    front.setAttribute("d", "M0 -13 C " + (-7 + dx * .45) + " " + (-52 + dy * .6) +
      " " + (-68 + dx) + " " + (-43 + dy) + " " + (-70 + dx) + " " + (6 + dy) +
      " Q " + (-72 + dx) + " " + (48 + dy) + " " + join);
    card.style.setProperty("--x", x.position + "px");
    card.style.setProperty("--y", y.position + "px");
    card.style.setProperty("--tilt", tilt.position - 6 + "deg");
    card.style.setProperty("--glint", tilt.position * 1.8 + "px");
  };

  paint();
  if (!draggable) {
    tray.removeAttribute("data-lift");
    tray.removeAttribute("data-sensing");
    options?.onSensingChange?.(false);
    return;
  }

  const events = new AbortController();
  const listenerOptions = { signal: events.signal };
  let frame = 0;
  let previous = 0;
  let reader: HTMLElement | undefined;
  let suppressClick = false;
  let grip: {
    id: number;
    startX: number;
    startY: number;
    offsetX: number;
    offsetY: number;
    centerX: number;
    centerY: number;
    originX: number;
    originY: number;
    halfWidth: number;
    halfHeight: number;
    scale: number;
    strap: boolean;
    moved: boolean;
    target: HTMLElement | undefined;
  } | undefined;

  const canDropNow = () => card.isConnected && card.ariaDisabled !== "true";

  const resolveTarget = (): HTMLElement | undefined => {
    if (!canDropNow()) return undefined;
    if (standalone) {
      const el = tray.querySelector<HTMLElement>("[data-badge-drop-target]");
      if (!el || !el.isConnected || el.ariaDisabled === "true" || el.closest("[inert]")) {
        return undefined;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 ? el : undefined;
    }
    return Array.from(form!.querySelectorAll<HTMLElement>(
      "[data-chat-provider-model-picker], [data-company-connect]",
    )).find((el) => el.getBoundingClientRect().width && !el.closest("[inert]"));
  };

  const advance = (axis: ReturnType<typeof spring>, dt: number, force: number, damping: number) => {
    axis.velocity += (axis.target - axis.position) * force * dt;
    axis.velocity *= Math.exp(-damping * dt);
    axis.position += axis.velocity * dt;
  };

  const tick = (time: number) => {
    const dt = Math.min(2, (time - previous) / (1000 / 60));
    previous = time;
    frame = 0;
    const held = grip?.moved;
    for (const axis of [x, y]) {
      advance(axis, dt, held ? .9 : .18, held ? .92 : .38);
    }
    tilt.target = reader ? 6 : Math.max(-19, Math.min(24, x.velocity * (grip?.strap ? -.9 : .68)));
    advance(tilt, dt, .2, .41);
    if (!grip?.strap) {
      ribbonX.target = Math.max(-34, Math.min(44, -x.velocity * 1.3));
      ribbonY.target = Math.max(-24, Math.min(26, -y.velocity));
    }
    advance(ribbonX, dt, .27, .3);
    advance(ribbonY, dt, .24, .32);
    if (springs.some((axis) => Math.abs(axis.position - axis.target) + Math.abs(axis.velocity) > .06)) {
      frame = requestAnimationFrame(tick);
    } else {
      for (const axis of springs) {
        axis.velocity = 0;
        axis.position = axis.target;
      }
      if (!grip) tray.removeAttribute("data-lift");
    }
    paint();
  };

  const animate = () => {
    if (motion?.matches) {
      x.position = x.target;
      y.position = y.target;
      tilt.position = reader ? 6 : 0;
      ribbonX.position = 0;
      ribbonY.position = 0;
      if (!grip) tray.removeAttribute("data-lift");
      paint();
    } else if (!frame) {
      previous = performance.now();
      frame = requestAnimationFrame(tick);
    }
  };

  const sense = (next?: HTMLElement) => {
    if (reader === next) return;
    const wasSensing = Boolean(reader);
    reader?.removeAttribute("data-badge-sensing");
    reader = next;
    reader?.setAttribute("data-badge-sensing", "");
    tray.toggleAttribute("data-sensing", !!reader);
    const isSensing = Boolean(reader);
    if (wasSensing !== isSensing) {
      options?.onSensingChange?.(isSensing);
    }
  };

  const release = (suppressFollowingClick = false) => {
    if (!grip) return;
    const id = grip.id;
    grip = undefined;
    if (suppressFollowingClick) suppressClick = true;
    if (card.hasPointerCapture(id)) card.releasePointerCapture(id);
    sense();
    for (const axis of springs) axis.target = 0;
    animate();
  };

  const evaluatePosition = (
    clientX: number,
    clientY: number,
    activeGrip: NonNullable<typeof grip>,
  ) => {
    const dx = clientX - activeGrip.startX;
    const dy = clientY - activeGrip.startY;
    const distance = Math.hypot(dx, dy);
    const give = activeGrip.strap ? Math.min(.82, 26 / Math.max(1, distance)) : 0;
    const rawX = activeGrip.offsetX + dx * (1 - give);
    const rawY = activeGrip.offsetY + dy * (1 - give);
    const target = standalone ? resolveTarget() : (activeGrip.target?.isConnected ? activeGrip.target : undefined);
    if (!target) {
      return { dx, dy, distance, give, rawX, rawY, target: undefined, snapped: false, dockX: rawX, dockY: rawY };
    }
    const rect = target.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 || target.closest("[inert]")) {
      return { dx, dy, distance, give, rawX, rawY, target: undefined, snapped: false, dockX: rawX, dockY: rawY };
    }
    if (standalone) {
      const cardCx = activeGrip.originX + rawX;
      const cardCy = activeGrip.originY + rawY;
      const coreHalfH = activeGrip.halfHeight * 0.45;
      const snapped =
        distToRect(clientX, clientY, rect) <= 14 ||
        rectToRectDist(
          cardCx - activeGrip.halfWidth,
          cardCy - coreHalfH,
          cardCx + activeGrip.halfWidth,
          cardCy + coreHalfH,
          rect,
        ) <= 4;
      const copyRect = tray.querySelector<HTMLElement>(".xt-badge-copy")?.getBoundingClientRect();
      const rightBarrier = copyRect ? Math.min(rect.left, copyRect.left) : rect.left;
      const horizontalGap = Math.max(12, Math.round(10 + 4 * activeGrip.scale));
      const anchorX =
        rightBarrier - (horizontalGap + 2) - activeGrip.halfWidth - activeGrip.originX;
      const dockX =
        rawX < anchorX
          ? rawX + (anchorX - rawX) * 0.55
          : anchorX + Math.tanh((rawX - anchorX) / 48) * 2;
      const trayRect = tray.getBoundingClientRect();
      const scrollViewport = tray.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
      const scrollClipped =
        scrollViewport !== null && getComputedStyle(scrollViewport).overflowY !== "visible";
      const scrollRect = scrollClipped ? scrollViewport.getBoundingClientRect() : null;
      const verticalClearance = Math.max(10, Math.round(10 * activeGrip.scale));
      const maxCenterY =
        Math.min(
          trayRect.bottom - verticalClearance,
          scrollRect ? scrollRect.bottom - (verticalClearance + 4) : Number.POSITIVE_INFINITY,
        ) - activeGrip.halfHeight;
      const minCenterY =
        Math.max(
          trayRect.top + 8,
          scrollRect ? scrollRect.top + 8 : Number.NEGATIVE_INFINITY,
        ) + activeGrip.halfHeight;
      const idealCenterY = rect.top + rect.height / 2 - activeGrip.halfHeight * 0.25;
      const clampedCenterY =
        minCenterY <= maxCenterY
          ? Math.max(minCenterY, Math.min(maxCenterY, idealCenterY))
          : maxCenterY;
      const anchorY = clampedCenterY - activeGrip.originY;
      const rawDockY = anchorY + Math.tanh((rawY - anchorY) / 44) * 6;
      const maxDockY = maxCenterY - activeGrip.originY;
      const minDockY = minCenterY - activeGrip.originY;
      const dockY =
        minDockY <= maxDockY
          ? Math.max(minDockY, Math.min(maxDockY, rawDockY))
          : maxDockY;
      return {
        dx,
        dy,
        distance,
        give,
        rawX,
        rawY,
        target,
        snapped,
        dockX,
        dockY,
      };
    }
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const near = (px: number, py: number) =>
      Math.hypot(Math.max(0, Math.abs(px - cx) - rect.width / 2), py - cy) < (reader ? 62 : 46);
    const snapped = near(clientX, clientY) || near(activeGrip.centerX + rawX, activeGrip.centerY + rawY);
    return {
      dx,
      dy,
      distance,
      give,
      rawX,
      rawY,
      target,
      snapped,
      dockX: cx - activeGrip.centerX,
      dockY: cy - activeGrip.centerY - 50,
    };
  };

  card.addEventListener("pointerdown", (event) => {
    if (!event.isPrimary || event.button !== 0 || grip || !canDropNow()) return;
    const rect = card.getBoundingClientRect();
    const pocket = card.parentElement?.getBoundingClientRect();
    const scale = Number.parseFloat(getComputedStyle(tray).getPropertyValue("--badge-scale")) || 1;
    const halfWidth = ((card.offsetWidth || 112) * scale) / 2;
    const halfHeight = ((card.offsetHeight || 150) * scale) / 2;
    const strap = event.target instanceof Element && !!event.target.closest("[data-strap]");
    suppressClick = strap;
    grip = {
      id: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      centerX: rect.left + rect.width / 2 - x.position,
      centerY: rect.top + rect.height / 2 - y.position,
      originX: pocket ? pocket.left + pocket.width / 2 : rect.left + rect.width / 2 - x.position,
      originY: pocket ? pocket.top + 34 * scale + halfHeight : rect.top + rect.height / 2 - y.position,
      halfWidth,
      halfHeight,
      scale,
      offsetX: x.position,
      offsetY: y.position,
      strap,
      moved: false,
      target: resolveTarget(),
    };
    try {
      card.setPointerCapture(event.pointerId);
    } catch {}
    x.target = x.position;
    y.target = y.position;
    x.velocity = y.velocity = 0;
    if (strap) {
      ribbonX.velocity -= 5;
      ribbonY.velocity -= 3;
    }
    tray.setAttribute("data-lift", "");
    animate();
  }, listenerOptions);

  card.addEventListener("pointermove", (event) => {
    if (!grip || grip.id !== event.pointerId) return;
    if (!canDropNow()) {
      release();
      return;
    }
    const evaluated = evaluatePosition(event.clientX, event.clientY, grip);
    if (evaluated.distance < 4 && !grip.moved) return;
    grip.moved = suppressClick = true;
    x.target = evaluated.snapped ? evaluated.dockX : evaluated.rawX;
    y.target = evaluated.snapped ? evaluated.dockY : evaluated.rawY;
    if (grip.strap) {
      ribbonX.target = Math.max(-44, Math.min(54, evaluated.dx * evaluated.give));
      ribbonY.target = Math.max(-34, Math.min(36, evaluated.dy * evaluated.give));
    }
    sense(evaluated.snapped ? evaluated.target : undefined);
    animate();
  }, listenerOptions);

  card.addEventListener("pointerup", (event) => {
    if (!grip || event.pointerId !== grip.id) return;
    const activeGrip = grip;
    let hit = false;
    if (activeGrip.moved && canDropNow()) {
      const evaluated = evaluatePosition(event.clientX, event.clientY, activeGrip);
      hit = Boolean(evaluated.snapped && evaluated.target?.isConnected);
    }
    release();
    if (hit) verify();
  }, listenerOptions);

  card.addEventListener("click", (event) => {
    if (suppressClick && event.detail > 0) {
      suppressClick = false;
      event.preventDefault();
      event.stopPropagation();
    }
  }, { ...listenerOptions, capture: true });

  window.addEventListener("keydown", (event) => {
    if (!grip || event.key !== "Escape") return;
    release(true);
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
  }, { ...listenerOptions, capture: true });

  const cancelGesture = () => release(true);
  card.addEventListener("lostpointercapture", cancelGesture, listenerOptions);
  card.addEventListener("pointercancel", cancelGesture, listenerOptions);
  window.addEventListener("blur", cancelGesture, listenerOptions);
  window.addEventListener("resize", cancelGesture, listenerOptions);
  motion?.addEventListener?.("change", () => {
    cancelAnimationFrame(frame);
    frame = 0;
    release(true);
    animate();
  }, listenerOptions);

  return () => {
    events.abort();
    release();
    cancelAnimationFrame(frame);
    frame = 0;
    for (const axis of springs) {
      axis.position = 0;
      axis.velocity = 0;
      axis.target = 0;
    }
    tray.removeAttribute("data-lift");
    paint();
  };
}
