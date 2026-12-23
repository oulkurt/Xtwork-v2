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

export function XtworkBluePlush({ quiet }: { readonly quiet: boolean }) {
  const characterRef = useRef<HTMLDivElement | null>(null);
  const shadowRef = useRef<HTMLSpanElement | null>(null);
  const quietRef = useRef(quiet);
  const startedRef = useRef(false);
  const settledRef = useRef(false);
  const [assetsReady, setAssetsReady] = useState(false);
  const assetsSeenRef = useRef(new Set<string>());

  quietRef.current = quiet;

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
  );
}
