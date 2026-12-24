import { useEffect, useLayoutEffect, useRef, useState } from "react";
import eyeLeftUrl from "./assets/xtwork-blue-plush-eye-left.webp";
import eyeRightUrl from "./assets/xtwork-blue-plush-eye-right.webp";
import plushUrl from "./assets/xtwork-blue-plush.webp";
import "./xtworkBluePlush.css";

const POSE_MS = 900;
const BLINK_DELAY_MS = 485;
const BLINK_MS = 165;
const QUIET_MS = 260;

const REST_TRANSFORM = "translate(0px, 8px) rotate(-0.6deg)";
const REST_SHADOW = "translate(0px, 0px) scale(1.02, 1)";
const REST_SHADOW_OPACITY = 0.52;
const EASE_OUT = "cubic-bezier(0.22, 1, 0.36, 1)";
const NORMAL_EYE_TRANSFORM = "rotate(11deg) scale(1, 1)";

const GAZE_MAX_X_RATIO = 0.016;
const GAZE_MAX_UP_RATIO = 0.0075;
const GAZE_MAX_DOWN_RATIO = 0.0135;
const GAZE_CENTER_X_RATIO = 0.468;
const GAZE_CENTER_Y_RATIO = 0.655;
const GAZE_FOLLOW_LAMBDA = 14;
const GAZE_RETURN_LAMBDA = 11;
const GAZE_STOP_EPSILON = 0.03;

function eyeVerticalScale(transform: string) {
  if (transform === "none") return 1;
  try {
    const matrix = new DOMMatrixReadOnly(transform);
    return matrix.d;
  } catch {
    return 1;
  }
}

function restoreEyes(eyes: HTMLElement[], arcs: HTMLElement[]) {
  eyes.forEach((eye, eyeIndex) => {
    const arc = arcs[eyeIndex];
    const eyeAnimations = eye.getAnimations({ subtree: false });
    const arcAnimations = arc?.getAnimations({ subtree: false }) ?? [];
    const transform = window.getComputedStyle(eye).transform;
    const compressing = eyeVerticalScale(transform) < 0.96;
    const arcOpacity = arc ? Number.parseFloat(window.getComputedStyle(arc).opacity) : 0;
    for (const animation of eyeAnimations) animation.cancel();
    for (const animation of arcAnimations) animation.cancel();
    if (arc && arcOpacity > 0.02) {
      arc.animate([{ opacity: arcOpacity }, { opacity: 0 }], {
        duration: 45,
        easing: "ease-out",
      });
    }
    if (!compressing) return;
    eye.animate(
      [
        { transform: transform === "none" ? NORMAL_EYE_TRANSFORM : transform },
        { transform: NORMAL_EYE_TRANSFORM },
      ],
      { duration: 70, easing: "ease-out" },
    );
  });
}

function isPointerInsideExternalOverlay(target: EventTarget | null, root: HTMLElement): boolean {
  if (!(target instanceof Element)) return false;
  const overlay = target.closest(
    '[role="dialog"]:not([data-ending-style]), [role="alertdialog"]:not([data-ending-style]), [role="menu"]:not([data-ending-style]), [role="listbox"]:not([data-ending-style])',
  );
  if (overlay === null || overlay.contains(root)) return false;
  return overlay.getAttribute("data-allow-plush-gaze") !== "true";
}

export function XtworkBluePlush({
  quiet,
  gazePaused = false,
  gazeLayoutKey,
}: {
  readonly quiet: boolean;
  readonly gazePaused?: boolean | undefined;
  readonly gazeLayoutKey?: string | undefined;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const characterRef = useRef<HTMLDivElement | null>(null);
  const shadowRef = useRef<HTMLSpanElement | null>(null);
  const eyesLayerRef = useRef<HTMLDivElement | null>(null);
  const quietRef = useRef(quiet);
  const gazePausedRef = useRef(gazePaused);
  const recenterGazeRef = useRef<((instant?: boolean) => void) | null>(null);
  const invalidateRectRef = useRef<(() => void) | null>(null);
  const startedRef = useRef(false);
  const settledRef = useRef(false);
  const [assetsReady, setAssetsReady] = useState(false);
  const assetsSeenRef = useRef(new Set<string>());

  quietRef.current = quiet;
  gazePausedRef.current = gazePaused;

  useEffect(() => {
    if (gazePaused) {
      recenterGazeRef.current?.(false);
    }
  }, [gazePaused]);

  useEffect(() => {
    invalidateRectRef.current?.();
  }, [gazeLayoutKey]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    const root = rootRef.current;
    if (!root) return;

    const reduceQuery =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    const finePointerQuery =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(hover: hover) and (pointer: fine)")
        : null;

    let reducedMotion = reduceQuery?.matches ?? false;
    let finePointer = finePointerQuery ? finePointerQuery.matches : true;
    let touchBlocked = !finePointer;
    let cachedRect: DOMRect | null = null;
    let pendingPointer: { readonly x: number; readonly y: number } | null = null;
    let rafId = 0;
    let lastTimestamp = 0;
    let returning = false;
    let curX = 0;
    let curY = 0;
    let targetX = 0;
    let targetY = 0;

    const applyTransform = () => {
      const layer = eyesLayerRef.current;
      if (!layer) return;
      layer.style.transform =
        Math.abs(curX) < 0.005 && Math.abs(curY) < 0.005
          ? ""
          : `translate3d(${curX.toFixed(2)}px, ${curY.toFixed(2)}px, 0)`;
    };

    const stopLoop = () => {
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      lastTimestamp = 0;
    };

    const snapCenter = () => {
      stopLoop();
      pendingPointer = null;
      returning = false;
      curX = 0;
      curY = 0;
      targetX = 0;
      targetY = 0;
      applyTransform();
    };

    const step = (now: number) => {
      rafId = 0;
      if (reducedMotion || document.hidden) {
        snapCenter();
        return;
      }
      if (pendingPointer !== null) {
        const pointer = pendingPointer;
        pendingPointer = null;
        if (!gazePausedRef.current && !touchBlocked && finePointer) {
          if (!cachedRect) cachedRect = root.getBoundingClientRect();
          if (cachedRect.width > 0 && cachedRect.height > 0) {
            const centerX = cachedRect.left + cachedRect.width * GAZE_CENTER_X_RATIO;
            const centerY = cachedRect.top + cachedRect.height * GAZE_CENTER_Y_RATIO;
            const radius = Math.max(cachedRect.width * 1.15, 220);
            const rawX = (pointer.x - centerX) / radius;
            const rawY = (pointer.y - centerY) / radius;
            const mag = Math.hypot(rawX, rawY);
            const scale = mag > 1e-4 ? Math.tanh(mag) / mag : 0;
            const nx = rawX * scale;
            const ny = rawY * scale;
            targetX = nx * cachedRect.width * GAZE_MAX_X_RATIO;
            targetY = ny * cachedRect.height * (ny < 0 ? GAZE_MAX_UP_RATIO : GAZE_MAX_DOWN_RATIO);
            returning = false;
          }
        }
      }

      const dt =
        lastTimestamp > 0 ? Math.min(0.05, Math.max(0.001, (now - lastTimestamp) / 1000)) : 1 / 60;
      lastTimestamp = now;
      const alpha = 1 - Math.exp(-(returning ? GAZE_RETURN_LAMBDA : GAZE_FOLLOW_LAMBDA) * dt);

      curX += (targetX - curX) * alpha;
      curY += (targetY - curY) * alpha;

      if (
        Math.abs(targetX - curX) < GAZE_STOP_EPSILON &&
        Math.abs(targetY - curY) < GAZE_STOP_EPSILON
      ) {
        curX = targetX;
        curY = targetY;
        applyTransform();
        lastTimestamp = 0;
        return;
      }

      applyTransform();
      rafId = window.requestAnimationFrame(step);
    };

    const scheduleStep = () => {
      if (rafId === 0) rafId = window.requestAnimationFrame(step);
    };

    const recenter = (instant = false) => {
      pendingPointer = null;
      if (instant || reducedMotion) {
        snapCenter();
        return;
      }
      targetX = 0;
      targetY = 0;
      returning = true;
      if (Math.abs(curX) < GAZE_STOP_EPSILON && Math.abs(curY) < GAZE_STOP_EPSILON) {
        snapCenter();
        return;
      }
      scheduleStep();
    };

    recenterGazeRef.current = recenter;

    const invalidateRect = () => {
      cachedRect = null;
    };
    invalidateRectRef.current = invalidateRect;

    const onPointerMove = (event: PointerEvent) => {
      if (reducedMotion || document.hidden) return;
      if (event.pointerType === "touch" || event.pointerType === "pen") {
        touchBlocked = true;
        recenter(false);
        return;
      }
      if (event.pointerType === "mouse") {
        if (!finePointer) return;
        touchBlocked = false;
      } else if (touchBlocked || !finePointer) {
        return;
      }
      if (gazePausedRef.current || isPointerInsideExternalOverlay(event.target, root)) {
        recenter(false);
        return;
      }
      if (rafId === 0) cachedRect = null;
      pendingPointer = { x: event.clientX, y: event.clientY };
      scheduleStep();
    };

    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType === "touch" || event.pointerType === "pen") {
        touchBlocked = true;
        recenter(false);
      }
    };

    const onMouseLeave = () => recenter(false);
    const onWindowBlur = () => recenter(false);
    const onVisibilityChange = () => {
      if (document.hidden) recenter(true);
    };
    const onReduceChange = (event: MediaQueryListEvent) => {
      reducedMotion = event.matches;
      if (reducedMotion) snapCenter();
    };
    const onFinePointerChange = (event: MediaQueryListEvent) => {
      finePointer = event.matches;
      if (!finePointer) {
        touchBlocked = true;
        recenter(false);
      }
    };

    const resizeObserver =
      typeof ResizeObserver === "function" ? new ResizeObserver(invalidateRect) : null;
    resizeObserver?.observe(root);

    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("pointerdown", onPointerDown, { passive: true });
    document.addEventListener("mouseleave", onMouseLeave);
    window.addEventListener("blur", onWindowBlur);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("resize", invalidateRect, { passive: true });
    reduceQuery?.addEventListener?.("change", onReduceChange);
    finePointerQuery?.addEventListener?.("change", onFinePointerChange);

    if (reducedMotion || gazePausedRef.current || touchBlocked) {
      snapCenter();
    }

    return () => {
      recenterGazeRef.current = null;
      invalidateRectRef.current = null;
      stopLoop();
      resizeObserver?.disconnect();
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("mouseleave", onMouseLeave);
      window.removeEventListener("blur", onWindowBlur);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("resize", invalidateRect);
      reduceQuery?.removeEventListener?.("change", onReduceChange);
      finePointerQuery?.removeEventListener?.("change", onFinePointerChange);
      snapCenter();
    };
  }, []);

  useLayoutEffect(() => {
    if (!assetsReady || startedRef.current || quietRef.current) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const character = characterRef.current;
    const shadow = shadowRef.current;
    if (!character || !shadow) return;
    startedRef.current = true;

    character.animate(
      [
        {
          transform: "translate(5px, 30px) rotate(-1.4deg)",
          opacity: 0.4,
          offset: 0,
          easing: EASE_OUT,
        },
        {
          transform: "translate(0.7px, 5px) rotate(-0.35deg)",
          opacity: 1,
          offset: 218 / POSE_MS,
        },
        {
          transform: "translate(-0.8px, -3px) rotate(1.1deg)",
          opacity: 1,
          offset: 338 / POSE_MS,
        },
        {
          transform: "translate(0px, 0px) rotate(0deg)",
          opacity: 1,
          offset: 420 / POSE_MS,
        },
        {
          transform: "translate(0px, 0px) rotate(0deg)",
          opacity: 1,
          offset: 710 / POSE_MS,
          easing: "cubic-bezier(0.3, 0.8, 0.35, 1)",
        },
        {
          transform: "translate(-1.2px, -2.6px) rotate(0.55deg)",
          opacity: 1,
          offset: 820 / POSE_MS,
        },
        {
          transform: "translate(-1px, -2px) rotate(0.45deg)",
          opacity: 1,
          offset: 1,
        },
      ],
      { duration: POSE_MS, fill: "forwards" },
    );

    shadow.animate(
      [
        {
          transform: "translate(4px, -2px) scale(0.72, 0.82)",
          opacity: 0.16,
          offset: 0,
          easing: EASE_OUT,
        },
        {
          transform: "translate(1px, 0px) scale(0.88, 0.94)",
          opacity: 0.34,
          offset: 210 / POSE_MS,
        },
        {
          transform: "translate(0px, 0px) scale(1.09, 1)",
          opacity: 0.62,
          offset: 336 / POSE_MS,
        },
        {
          transform: "translate(0px, 0px) scale(1.06, 1)",
          opacity: 0.56,
          offset: 420 / POSE_MS,
        },
        {
          transform: "translate(0px, 0px) scale(1.06, 1)",
          opacity: 0.56,
          offset: 1,
        },
      ],
      { duration: POSE_MS, fill: "forwards" },
    );

    for (const eye of Array.from(character.querySelectorAll<HTMLElement>(".xtwork-blue-plush-eye-squash"))) {
      eye.animate(
        [
          { transform: NORMAL_EYE_TRANSFORM, offset: 0 },
          { transform: "rotate(11deg) scale(1, 0.42)", offset: 0.34 },
          { transform: "rotate(11deg) scale(1, 0.055)", offset: 0.48 },
          { transform: "rotate(11deg) scale(1, 0.055)", offset: 0.66 },
          { transform: "rotate(11deg) scale(1, 0.42)", offset: 0.82 },
          { transform: NORMAL_EYE_TRANSFORM, offset: 1 },
        ],
        {
          duration: BLINK_MS,
          delay: BLINK_DELAY_MS,
          easing: "ease-in-out",
          fill: "backwards",
        },
      );
    }

    for (const arc of Array.from(character.querySelectorAll<HTMLElement>(".xtwork-blue-plush-arc"))) {
      arc.animate(
        [
          { opacity: 0, offset: 0 },
          { opacity: 0, offset: 0.4 },
          { opacity: 1, offset: 0.52 },
          { opacity: 1, offset: 0.7 },
          { opacity: 0, offset: 0.88 },
          { opacity: 0, offset: 1 },
        ],
        {
          duration: BLINK_MS,
          delay: BLINK_DELAY_MS,
          easing: "ease-in-out",
          fill: "backwards",
        },
      );
    }
  }, [assetsReady]);

  useLayoutEffect(() => {
    const character = characterRef.current;
    const shadow = shadowRef.current;
    if (!character || !shadow) return;
    if (!quiet || settledRef.current) return;
    settledRef.current = true;

    const eyes = Array.from(character.querySelectorAll<HTMLElement>(".xtwork-blue-plush-eye-squash"));
    const arcs = Array.from(character.querySelectorAll<HTMLElement>(".xtwork-blue-plush-arc"));
    if (startedRef.current) restoreEyes(eyes, arcs);

    for (const animation of character.getAnimations({ subtree: false })) {
      animation.commitStyles();
      animation.cancel();
    }
    for (const animation of shadow.getAnimations({ subtree: false })) {
      animation.commitStyles();
      animation.cancel();
    }
    if (!startedRef.current) return;

    character.animate([{ transform: REST_TRANSFORM, opacity: 1 }], {
      duration: QUIET_MS,
      easing: EASE_OUT,
      fill: "forwards",
    });
    shadow.animate([{ transform: REST_SHADOW, opacity: REST_SHADOW_OPACITY }], {
      duration: QUIET_MS,
      easing: EASE_OUT,
      fill: "forwards",
    });
  }, [quiet]);

  useEffect(() => {
    return () => {
      for (const element of [characterRef.current, shadowRef.current]) {
        if (!element) continue;
        for (const animation of element.getAnimations({ subtree: true })) animation.cancel();
      }
    };
  }, []);

  const markAssetReady = (key: string) => {
    const seen = assetsSeenRef.current;
    if (seen.has(key)) return;
    seen.add(key);
    if (seen.size === 3) setAssetsReady(true);
  };

  const markAssetFailed = () => {
    assetsSeenRef.current.clear();
    setAssetsReady(false);
  };

  return (
    <div
      ref={rootRef}
      aria-hidden="true"
      className={`xtwork-blue-plush${assetsReady ? " xtwork-blue-plush-ready" : ""}`}
    >
      <span ref={shadowRef} className="xtwork-blue-plush-shadow" />
      <div ref={characterRef} className="xtwork-blue-plush-character">
        <img
          className="xtwork-blue-plush-image"
          src={plushUrl}
          alt=""
          width={680}
          height={680}
          draggable={false}
          decoding="async"
          fetchPriority="high"
          onLoad={() => markAssetReady("base")}
          onError={markAssetFailed}
        />
        <div ref={eyesLayerRef} className="xtwork-blue-plush-eyes">
          {(
            [
              ["left", eyeLeftUrl, 144, 216, "50% 50%"],
              ["right", eyeRightUrl, 146, 224, "50% 50%"],
            ] as const
          ).map(([eye, source, width, height, origin]) => (
            <div key={eye} className={`xtwork-blue-plush-eye xtwork-blue-plush-eye-${eye}`}>
              <div className="xtwork-blue-plush-eye-squash" style={{ transformOrigin: origin }}>
                <img
                  className="xtwork-blue-plush-eye-image"
                  src={source}
                  alt=""
                  width={width}
                  height={height}
                  draggable={false}
                  decoding="async"
                  onLoad={() => markAssetReady(eye)}
                  onError={markAssetFailed}
                />
              </div>
            </div>
          ))}
          <svg
            className="xtwork-blue-plush-arc xtwork-blue-plush-arc-left"
            viewBox="0 0 92 30"
            width="92"
            height="30"
            focusable="false"
            aria-hidden="true"
          >
            <path d="M 10.2 7.4 Q 41.9 27.8 78.9 20.7" />
            <path className="xtwork-blue-plush-arc-highlight" d="M 15.8 8.2 Q 42.1 23.9 72.7 18.8" />
          </svg>
          <svg
            className="xtwork-blue-plush-arc xtwork-blue-plush-arc-right"
            viewBox="0 0 96 31"
            width="96"
            height="31"
            focusable="false"
            aria-hidden="true"
          >
            <path d="M 10.5 7.5 Q 44.1 28.3 83.1 21.6" />
            <path className="xtwork-blue-plush-arc-highlight" d="M 16.3 8.3 Q 44.4 24.2 76.7 19.6" />
          </svg>
        </div>
      </div>
    </div>
  );
}
