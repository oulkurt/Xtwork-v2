export function attachBadgeMotion(card: HTMLButtonElement, verify: () => void) {
  const [back, front] = card.querySelectorAll<SVGPathElement>("path[id]");
  const tray = card.closest<HTMLElement>(".xt-badge-tray");
  const form = card.form;
  if (!back || !front || !tray || !form) return;
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const events = new AbortController();
  const options = { signal: events.signal };
  const spring = () => ({ position: 0, velocity: 0, target: 0 });
  const x = spring();
  const y = spring();
  const tilt = spring();
  const ribbonX = spring();
  const ribbonY = spring();
  const springs = [x, y, tilt, ribbonX, ribbonY];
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
    strap: boolean;
    moved: boolean;
    target: HTMLElement | undefined;
  } | undefined;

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
    if (motion.matches) {
      x.position = x.target;
      y.position = y.target;
      for (const axis of [tilt, ribbonX, ribbonY]) axis.position = 0;
      if (!grip) tray.removeAttribute("data-lift");
      paint();
    } else if (!frame) {
      previous = performance.now();
      frame = requestAnimationFrame(tick);
    }
  };
  const sense = (next?: HTMLElement) => {
    if (reader === next) return;
    reader?.removeAttribute("data-badge-sensing");
    reader = next;
    reader?.setAttribute("data-badge-sensing", "");
    tray.toggleAttribute("data-sensing", !!reader);
  };
  const release = () => {
    if (!grip) return;
    const id = grip.id;
    grip = undefined;
    if (card.hasPointerCapture(id)) card.releasePointerCapture(id);
    sense();
    for (const axis of springs) axis.target = 0;
    animate();
  };

  card.addEventListener("pointerdown", (event) => {
    if (!event.isPrimary || event.button !== 0 || grip || card.ariaDisabled === "true") return;
    const rect = card.getBoundingClientRect();
    const strap = event.target instanceof Element && !!event.target.closest("[data-strap]");
    suppressClick = strap;
    grip = {
      id: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      centerX: rect.left + rect.width / 2 - x.position,
      centerY: rect.top + rect.height / 2 - y.position,
      offsetX: x.position,
      offsetY: y.position,
      strap,
      moved: false,
      target: Array.from(form.querySelectorAll<HTMLElement>(
        "[data-chat-provider-model-picker], [data-company-connect]",
      )).find((el) => el.getBoundingClientRect().width && !el.closest("[inert]")),
    };
    card.setPointerCapture(event.pointerId);
    x.target = x.position;
    y.target = y.position;
    x.velocity = y.velocity = 0;
    if (strap) {
      ribbonX.velocity -= 5;
      ribbonY.velocity -= 3;
    }
    tray.setAttribute("data-lift", "");
    animate();
  }, options);
  card.addEventListener("pointermove", (event) => {
    if (!grip || grip.id !== event.pointerId) return;
    const dx = event.clientX - grip.startX;
    const dy = event.clientY - grip.startY;
    const distance = Math.hypot(dx, dy);
    if (distance < 4 && !grip.moved) return;
    grip.moved = suppressClick = true;
    const give = grip.strap ? Math.min(.82, 26 / Math.max(1, distance)) : 0;
    x.target = grip.offsetX + dx * (1 - give);
    y.target = grip.offsetY + dy * (1 - give);
    if (grip.strap) {
      ribbonX.target = dx * give;
      ribbonY.target = dy * give;
    }
    const target = grip.target;
    if (target?.isConnected) {
      const rect = target.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const near = (px: number, py: number) =>
        Math.hypot(Math.max(0, Math.abs(px - cx) - rect.width / 2), py - cy) < (reader ? 62 : 46);
      const snapped = near(event.clientX, event.clientY) || near(grip.centerX + x.target, grip.centerY + y.target);
      sense(snapped ? target : undefined);
      if (snapped) {
        x.target = cx - grip.centerX;
        y.target = cy - grip.centerY - 50;
      }
    } else sense();
    animate();
  }, options);
  card.addEventListener("pointerup", (event) => {
    if (event.pointerId !== grip?.id) return;
    const hit = reader?.isConnected;
    release();
    if (hit) verify();
  }, options);
  card.addEventListener("click", (event) => {
    if (suppressClick && event.detail > 0) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, { ...options, capture: true });
  card.addEventListener("lostpointercapture", release, options);
  card.addEventListener("pointercancel", release, options);
  window.addEventListener("blur", release, options);
  window.addEventListener("resize", release, options);
  motion.addEventListener("change", () => {
    cancelAnimationFrame(frame);
    frame = 0;
    release();
    animate();
  }, options);
  paint();
  return () => {
    events.abort();
    release();
    cancelAnimationFrame(frame);
  };
}
