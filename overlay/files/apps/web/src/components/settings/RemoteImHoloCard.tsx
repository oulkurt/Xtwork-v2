import {
  useEffect,
  useRef,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { KeyRoundIcon, QrCodeIcon } from "lucide-react";
import { RemoteImPlatformIcon } from "./RemoteImPlatformIcon";
import { REMOTE_IM_CHANNELS, type RemoteImChannel } from "./remoteImThemes";
import "./remoteImHoloCard.css";

export interface RemoteImHoloCardProps {
  readonly channel: RemoteImChannel;
  readonly flipped: boolean;
  readonly statusBadge: ReactNode;
  readonly connectedSummary?: string | undefined;
  readonly onFlipQr: () => void;
  readonly onFlipManual?: () => void;
  readonly onFlipFront: () => void;
  readonly backContent: ReactNode;
}

const SWAY_PHASES: Readonly<Record<RemoteImChannel, number>> = {
  feishu: 0,
  wecom: 2.1,
  wechat: 4.2,
};

const REST_LIGHT_X = 34;
const REST_LIGHT_Y = 22;
const MAX_TILT_DEG = 9;
const TILT_STIFFNESS = 130;
const TILT_DAMPING = 16;
const LIGHT_STIFFNESS = 160;
const LIGHT_DAMPING = 25.3;
const SWAY_QUANTIZE_DEG = 0.1;
const SETTLE_EPSILON = 0.004;

function clamp01(value: number) {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

interface HoloMotionState {
  rx: number;
  ry: number;
  vrx: number;
  vry: number;
  targetRx: number;
  targetRy: number;
  lx: number;
  ly: number;
  vlx: number;
  vly: number;
  targetLx: number;
  targetLy: number;
  on: number;
  swayBlend: number;
  hovering: boolean;
  visible: boolean;
  rafId: number;
  lastTime: number;
  lastTransform: string;
  lastWrite: {
    lx: number;
    ly: number;
    on: number;
    px: number;
    py: number;
    seal: number;
  };
  written: boolean;
  shadowTransform: string;
  wake: () => void;
}

export function RemoteImHoloCard({
  channel,
  flipped,
  statusBadge,
  connectedSummary,
  onFlipQr,
  onFlipManual,
  onFlipFront,
  backContent,
}: RemoteImHoloCardProps) {
  const meta = REMOTE_IM_CHANNELS[channel];
  const sceneRef = useRef<HTMLDivElement>(null);
  const tiltRef = useRef<HTMLDivElement>(null);
  const shadowRef = useRef<HTMLDivElement>(null);
  const frontFaceRef = useRef<HTMLDivElement>(null);
  const backFaceRef = useRef<HTMLDivElement>(null);
  const prevFlippedRef = useRef(flipped);
  const flippedRef = useRef(flipped);
  const flipAnimTimerRef = useRef<number>(0);
  const motionRef = useRef<HoloMotionState | null>(null);

  useEffect(() => {
    flippedRef.current = flipped;
    const motion = motionRef.current;
    if (motion) {
      if (flipped) {
        motion.targetRx = 0;
        motion.targetRy = 0;
        motion.targetLx = REST_LIGHT_X;
        motion.targetLy = REST_LIGHT_Y;
      }
      motion.wake();
    }
    const scene = sceneRef.current;
    if (scene) {
      scene.dataset.flipping = "true";
      if (flipAnimTimerRef.current !== 0) {
        window.clearTimeout(flipAnimTimerRef.current);
      }
      flipAnimTimerRef.current = window.setTimeout(() => {
        flipAnimTimerRef.current = 0;
        const current = sceneRef.current;
        if (current) current.dataset.flipping = "false";
      }, 420);
    }
  }, [flipped]);

  useEffect(() => {
    return () => {
      if (flipAnimTimerRef.current !== 0) {
        window.clearTimeout(flipAnimTimerRef.current);
        flipAnimTimerRef.current = 0;
      }
    };
  }, []);

  useEffect(() => {
    const wasFlipped = prevFlippedRef.current;
    prevFlippedRef.current = flipped;
    if (!wasFlipped && flipped) {
      const target =
        backFaceRef.current?.querySelector<HTMLElement>("input:not([disabled])") ??
        backFaceRef.current;
      target?.focus({ preventScroll: true });
    } else if (wasFlipped && !flipped) {
      if (
        sceneRef.current?.contains(document.activeElement) ||
        document.activeElement === document.body
      ) {
        frontFaceRef.current?.focus({ preventScroll: true });
      }
    }
  }, [flipped]);

  useEffect(() => {
    const scene = sceneRef.current;
    const tiltEl = tiltRef.current;
    const shadowEl = shadowRef.current;
    if (!scene || !tiltEl) return;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

    const motion: HoloMotionState = {
      rx: 0,
      ry: 0,
      vrx: 0,
      vry: 0,
      targetRx: 0,
      targetRy: 0,
      lx: REST_LIGHT_X,
      ly: REST_LIGHT_Y,
      vlx: 0,
      vly: 0,
      targetLx: REST_LIGHT_X,
      targetLy: REST_LIGHT_Y,
      on: 0,
      swayBlend: 0,
      hovering: false,
      visible: true,
      rafId: 0,
      lastTime: 0,
      lastTransform: "",
      lastWrite: { lx: NaN, ly: NaN, on: NaN, px: NaN, py: NaN, seal: NaN },
      written: false,
      shadowTransform: "",
      wake: () => undefined,
    };
    motionRef.current = motion;

    const tiltAllowed = () => !flippedRef.current && !reduceMotion.matches;
    const swayEligible = () =>
      tiltAllowed() &&
      !motion.hovering &&
      motion.visible &&
      document.visibilityState === "visible";

    const writeLightVars = (
      lightX: number,
      lightY: number,
      onValue: number,
      px: number,
      py: number,
      sealAngle: number,
    ) => {
      const last = motion.lastWrite;
      const changed =
        !motion.written ||
        Math.abs(lightX - last.lx) >= 0.002 ||
        Math.abs(lightY - last.ly) >= 0.002 ||
        Math.abs(onValue - last.on) >= 0.002 ||
        Math.abs(px - last.px) >= 0.002 ||
        Math.abs(py - last.py) >= 0.002 ||
        Math.abs(sealAngle - last.seal) >= 0.002;
      if (!changed) return;
      motion.written = true;
      motion.lastWrite = { lx: lightX, ly: lightY, on: onValue, px, py, seal: sealAngle };
      const style = scene.style;
      style.setProperty("--holo-lx", `${lightX.toFixed(3)}%`);
      style.setProperty("--holo-ly", `${lightY.toFixed(3)}%`);
      style.setProperty("--holo-on", onValue.toFixed(3));
      style.setProperty("--holo-px", px.toFixed(3));
      style.setProperty("--holo-py", py.toFixed(3));
      style.setProperty("--holo-seal-angle", `${sealAngle.toFixed(2)}deg`);
    };

    const tick = (now: number) => {
      motion.rafId = 0;
      const rawDt = (now - motion.lastTime) / 1000;
      const dt = Math.min(0.05, rawDt > 0 ? rawDt : 0.016);
      motion.lastTime = now;

      if (reduceMotion.matches) {
        if (motion.lastTransform !== "") {
          tiltEl.style.transform = "";
          motion.lastTransform = "";
        }
        writeLightVars(REST_LIGHT_X, REST_LIGHT_Y, 0, -0.32, -0.56, 0);
        return;
      }

      const eligible = swayEligible();
      const blendDir = eligible ? 1 : -1;
      const blendRate = blendDir > 0 ? 0.7 : 5;
      motion.swayBlend = clamp01(motion.swayBlend + blendDir * blendRate * dt);

      const allowed = tiltAllowed();
      const targetRx = allowed ? motion.targetRx : 0;
      const targetRy = allowed ? motion.targetRy : 0;
      const ax = TILT_STIFFNESS * (targetRx - motion.rx) - TILT_DAMPING * motion.vrx;
      const ay = TILT_STIFFNESS * (targetRy - motion.ry) - TILT_DAMPING * motion.vry;
      motion.vrx += ax * dt;
      motion.vry += ay * dt;
      motion.rx += motion.vrx * dt;
      motion.ry += motion.vry * dt;

      const lightAx = LIGHT_STIFFNESS * (motion.targetLx - motion.lx) - LIGHT_DAMPING * motion.vlx;
      const lightAy = LIGHT_STIFFNESS * (motion.targetLy - motion.ly) - LIGHT_DAMPING * motion.vly;
      motion.vlx += lightAx * dt;
      motion.vly += lightAy * dt;
      motion.lx += motion.vlx * dt;
      motion.ly += motion.vly * dt;

      const onTarget = motion.hovering ? 1 : 0;
      motion.on += (onTarget - motion.on) * (1 - Math.exp(-7 * dt));

      let swayRx = 0;
      let swayRy = 0;
      if (motion.swayBlend > 0.001) {
        const t = now / 1000 + SWAY_PHASES[channel];
        swayRx = (0.8 * Math.sin(0.9 * t + 0.6) + 0.4 * Math.sin(2.3 * t)) * motion.swayBlend;
        swayRy = (1.15 * Math.sin(0.7 * t) + 0.65 * Math.sin(1.9 * t + 1.2)) * motion.swayBlend;
      }

      const rawRx = motion.rx + swayRx;
      const rawRy = motion.ry + swayRy;
      const finalRx = Math.round(rawRx / SWAY_QUANTIZE_DEG) * SWAY_QUANTIZE_DEG;
      const finalRy = Math.round(rawRy / SWAY_QUANTIZE_DEG) * SWAY_QUANTIZE_DEG;

      const transform =
        finalRx === 0 && finalRy === 0
          ? ""
          : `rotateY(${finalRy.toFixed(2)}deg) rotateX(${finalRx.toFixed(2)}deg)`;
      if (transform !== motion.lastTransform) {
        motion.lastTransform = transform;
        tiltEl.style.transform = transform;
      }

      const shadowTransform = `translate3d(${(-finalRy * 1.8).toFixed(2)}px, ${(finalRx * 1.2).toFixed(2)}px, 0)`;
      if (shadowEl && shadowTransform !== motion.shadowTransform) {
        motion.shadowTransform = shadowTransform;
        shadowEl.style.transform = shadowTransform;
      }

      let lightX = motion.lx;
      let lightY = motion.ly;
      if (motion.swayBlend > 0.001 && !motion.hovering) {
        lightX += swayRy * 3;
        lightY -= swayRx * 3;
      }
      lightX = Math.max(2, Math.min(98, lightX));
      lightY = Math.max(2, Math.min(98, lightY));
      const px = (lightX - 50) / 50;
      const py = (lightY - 50) / 50;
      const sealAngle = Math.atan2(lightY - 50, lightX - 50) * (180 / Math.PI) * 1.5 + finalRy * 6;
      writeLightVars(lightX, lightY, motion.on, px, py, sealAngle);

      const tiltSettled =
        Math.abs(motion.rx - targetRx) < SETTLE_EPSILON &&
        Math.abs(motion.ry - targetRy) < SETTLE_EPSILON &&
        Math.abs(motion.vrx) < SETTLE_EPSILON &&
        Math.abs(motion.vry) < SETTLE_EPSILON;
      const lightSettled =
        Math.abs(motion.lx - motion.targetLx) < 0.01 &&
        Math.abs(motion.ly - motion.targetLy) < 0.01 &&
        Math.abs(motion.vlx) < 0.01 &&
        Math.abs(motion.vly) < 0.01;
      const onSettled = Math.abs(motion.on - onTarget) < 0.004;
      const swayActive = motion.swayBlend > 0.001;
      if (!(tiltSettled && lightSettled && onSettled) || swayActive) {
        motion.rafId = requestAnimationFrame(tick);
      }
    };

    const wake = () => {
      if (motion.rafId === 0 && !reduceMotion.matches) {
        motion.lastTime = performance.now();
        motion.rafId = requestAnimationFrame(tick);
      }
    };
    motion.wake = wake;

    const handlePointerMove = (event: PointerEvent) => {
      const rect = scene.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const fx = clamp01((event.clientX - rect.left) / rect.width);
      const fy = clamp01((event.clientY - rect.top) / rect.height);
      const nx = fx * 2 - 1;
      const ny = fy * 2 - 1;
      motion.hovering = true;
      motion.targetRx = -ny * MAX_TILT_DEG;
      motion.targetRy = nx * MAX_TILT_DEG;
      motion.targetLx = fx * 100;
      motion.targetLy = fy * 100;
      wake();
    };

    const handlePointerLeave = () => {
      motion.hovering = false;
      motion.targetRx = 0;
      motion.targetRy = 0;
      motion.targetLx = REST_LIGHT_X;
      motion.targetLy = REST_LIGHT_Y;
      wake();
    };

    const handleVisibilityChange = () => {
      wake();
    };

    const observer = new IntersectionObserver(
      (entries) => {
        motion.visible = entries[0]?.isIntersecting ?? true;
        wake();
      },
      { threshold: 0.05 },
    );
    observer.observe(scene);

    scene.addEventListener("pointermove", handlePointerMove);
    scene.addEventListener("pointerleave", handlePointerLeave);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    wake();

    return () => {
      observer.disconnect();
      scene.removeEventListener("pointermove", handlePointerMove);
      scene.removeEventListener("pointerleave", handlePointerLeave);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      if (motion.rafId !== 0) cancelAnimationFrame(motion.rafId);
      motion.rafId = 0;
      motionRef.current = null;
    };
  }, [channel]);

  const handleFrontClick = (event: MouseEvent<HTMLDivElement>) => {
    if (flipped) return;
    if ((event.target as HTMLElement | null)?.closest("[data-holo-action]")) return;
    onFlipQr();
  };

  const handleFrontKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (flipped) return;
    if ((event.target as HTMLElement | null)?.closest("[data-holo-action]")) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onFlipQr();
    }
  };

  const handleBackClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!flipped) return;
    if (
      (event.target as HTMLElement | null)?.closest(
        "button, a, input, textarea, select, label, form, output, [data-holo-interactive]",
      )
    ) {
      return;
    }
    onFlipFront();
  };

  const handleSceneKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (flipped && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onFlipFront();
    }
  };

  return (
    <div
      ref={sceneRef}
      data-testid={`holo-card-${channel}`}
      data-channel={channel}
      data-holo-card={channel}
      data-flipped={flipped ? "true" : "false"}
      className="xtwork-remote-card"
      onKeyDown={handleSceneKeyDown}
    >
      <div ref={shadowRef} className="xtwork-remote-shadow" aria-hidden="true" />
      <div ref={tiltRef} className="xtwork-remote-tilt">
        <div className="xtwork-remote-card-body">
          <div className="xtwork-remote-edge xtwork-remote-edge-left" aria-hidden="true" />
          <div className="xtwork-remote-edge xtwork-remote-edge-right" aria-hidden="true" />
          <div className="xtwork-remote-edge xtwork-remote-edge-top" aria-hidden="true" />
          <div className="xtwork-remote-edge xtwork-remote-edge-bottom" aria-hidden="true" />

          <div
            ref={frontFaceRef}
            role="button"
            tabIndex={flipped ? -1 : 0}
            aria-hidden={flipped}
            aria-expanded={flipped}
            aria-label={`连接${meta.name}，${meta.description}`}
            inert={flipped}
            className={`xtwork-remote-face xtwork-remote-face-front cursor-pointer justify-between gap-4 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background ${
              flipped ? "xtwork-remote-face-hidden" : "xtwork-remote-face-visible"
            }`}
            onClick={handleFrontClick}
            onKeyDown={handleFrontKeyDown}
          >
            <div className="xtwork-remote-foil" aria-hidden="true" />
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3">
                <span className="relative flex shrink-0 items-center justify-center">
                  <span className="xtwork-remote-aura" aria-hidden="true" />
                  <span className="xtwork-remote-icon-shift relative flex">
                    <RemoteImPlatformIcon channel={channel} size="lg" />
                  </span>
                </span>
                <div className="min-w-0">
                  <h3 className="truncate text-base font-semibold tracking-tight text-foreground">
                    {meta.name}
                  </h3>
                  <span className="text-[11px] text-muted-foreground">{meta.capabilityTag}</span>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2 pt-0.5">
                <span className="xtwork-remote-seal" aria-hidden="true" />
                {statusBadge}
              </div>
            </div>

            <div className="space-y-2">
              <p className="text-xs leading-relaxed text-muted-foreground">{meta.description}</p>
              {connectedSummary ? (
                <p className="truncate rounded-lg border border-border/60 bg-background/60 px-2.5 py-1.5 text-xs text-foreground">
                  {connectedSummary}
                </p>
              ) : null}
            </div>

            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                data-holo-action="qr"
                onClick={(event) => {
                  event.stopPropagation();
                  onFlipQr();
                }}
                className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg border border-border/80 bg-background/90 px-3 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <QrCodeIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />
                扫码连接
              </button>
              {meta.supportsManual && onFlipManual ? (
                <button
                  type="button"
                  data-holo-action="manual"
                  aria-label={`手动填入${meta.name}凭据`}
                  title="手动填入凭据"
                  onClick={(event) => {
                    event.stopPropagation();
                    onFlipManual();
                  }}
                  className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-border/70 bg-transparent px-2.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <KeyRoundIcon className="size-3.5" aria-hidden="true" />
                  凭据
                </button>
              ) : null}
            </div>
            <div className="xtwork-remote-glare" aria-hidden="true" />
            <div className="xtwork-remote-rim" aria-hidden="true" />
          </div>

          <div
            ref={backFaceRef}
            tabIndex={flipped ? -1 : undefined}
            aria-hidden={!flipped}
            inert={!flipped}
            className={`xtwork-remote-face xtwork-remote-face-back outline-none ${
              flipped ? "xtwork-remote-face-visible" : "xtwork-remote-face-hidden"
            }`}
            onClick={handleBackClick}
          >
            <div className="xtwork-remote-foil" aria-hidden="true" />
            {backContent}
            <div className="xtwork-remote-glare" aria-hidden="true" />
            <div className="xtwork-remote-rim" aria-hidden="true" />
          </div>
        </div>
      </div>
    </div>
  );
}
