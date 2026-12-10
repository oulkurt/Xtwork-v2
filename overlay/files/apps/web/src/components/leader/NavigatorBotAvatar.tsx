import { useEffect, useMemo, useRef, useState } from "react";
import {
  WinkfoldAvatar,
  type WinkfoldAvatarMotion,
} from "../../vendor/brand-assets/winkfold.mjs";
import "../xtwork/xtworkMotion.css";
import {
  createNavigatorAvatarControllerState,
  isLightAvatarBodyColor,
  parseNavigatorAvatar,
  resolveAvatarPresentation,
  stepNavigatorAvatarController,
  type AvatarMood,
  type AvatarState,
  type NavigatorAvatarControllerState,
  type NavigatorWorkSignals,
} from "./navigatorAvatarModel";

export interface NavigatorBotAvatarProps {
  readonly avatar: string | null | undefined;
  readonly leaderId?: string | undefined;
  readonly state?: AvatarState | undefined;
  readonly mood?: AvatarMood | "worried" | undefined;
  readonly size?: number | undefined;
  readonly followPointer?: boolean | undefined;
  readonly still?: boolean | undefined;
  readonly depth?: number | undefined;
  readonly replayNonce?: number | undefined;
  readonly activeHover?: boolean | undefined;
  readonly className?: string | undefined;
  readonly testId?: string | undefined;
}

export function useNavigatorAvatarPresentation(signals: NavigatorWorkSignals): {
  readonly state: AvatarState;
  readonly mood: AvatarMood;
} {
  const [controller, setController] = useState<NavigatorAvatarControllerState>(() =>
    stepNavigatorAvatarController(createNavigatorAvatarControllerState(), signals, Date.now()),
  );
  const [nowMs, setNowMs] = useState(() => Date.now());
  const latestSignalsRef = useRef(signals);

  const leaderStatus = signals.leaderStatus;
  const runningCount = signals.runningCount;
  const startingCount = signals.startingCount;
  const waitingCount = signals.waitingCount;
  const failedCount = signals.failedCount;
  const pendingApprovalCount = signals.pendingApprovalCount;
  const pausedPendingCount = signals.pausedPendingCount;
  const needsYouCount = signals.needsYouCount;
  const latestCompletedKey = signals.latestCompletedKey;
  const latestCompletedAtMs = signals.latestCompletedAtMs;
  const awarenessScopeKey = signals.awarenessScopeKey;
  const hasPinnedThread = Boolean(signals.pinnedThread);
  const pinnedStatus = signals.pinnedThread?.status;
  const pinnedRuntimeStatus = signals.pinnedThread?.runtimeStatus;
  const pinnedActivityRunStatus = signals.pinnedThread?.activityRunStatus;
  const pinnedBlockedOnThreadWait = signals.pinnedThread?.blockedOnThreadWait;
  const pinnedHasPendingRuntimeRequest = Boolean(signals.pinnedThread?.pendingRuntimeRequest);
  const pinnedLatestRunId = signals.pinnedThread?.latestRunId;
  const pinnedLatestRunStopRequested = signals.pinnedThread?.latestRunStopRequested;
  const pinnedHasAwaitedBackgroundWork = signals.pinnedThread?.hasAwaitedBackgroundWork;

  useEffect(() => {
    const nextSignals: NavigatorWorkSignals = {
      leaderStatus,
      runningCount,
      startingCount,
      waitingCount,
      failedCount,
      pendingApprovalCount,
      pausedPendingCount,
      needsYouCount,
      latestCompletedKey,
      latestCompletedAtMs,
      awarenessScopeKey,
      pinnedThread: hasPinnedThread
        ? {
            status: pinnedStatus,
            runtimeStatus: pinnedRuntimeStatus,
            activityRunStatus: pinnedActivityRunStatus,
            blockedOnThreadWait: pinnedBlockedOnThreadWait,
            pendingRuntimeRequest: pinnedHasPendingRuntimeRequest,
            latestRunId: pinnedLatestRunId,
            latestRunStopRequested: pinnedLatestRunStopRequested,
            hasAwaitedBackgroundWork: pinnedHasAwaitedBackgroundWork,
          }
        : null,
    };
    latestSignalsRef.current = nextSignals;
    const now = Date.now();
    setNowMs(now);
    setController((prev) => stepNavigatorAvatarController(prev, nextSignals, now));
  }, [
    leaderStatus,
    runningCount,
    startingCount,
    waitingCount,
    failedCount,
    pendingApprovalCount,
    pausedPendingCount,
    needsYouCount,
    latestCompletedKey,
    latestCompletedAtMs,
    awarenessScopeKey,
    hasPinnedThread,
    pinnedStatus,
    pinnedRuntimeStatus,
    pinnedActivityRunStatus,
    pinnedBlockedOnThreadWait,
    pinnedHasPendingRuntimeRequest,
    pinnedLatestRunId,
    pinnedLatestRunStopRequested,
    pinnedHasAwaitedBackgroundWork,
  ]);

  const presentation = resolveAvatarPresentation(controller, nowMs);

  useEffect(() => {
    if (presentation.nextWakeMs === null) return;
    const delay = Math.max(16, presentation.nextWakeMs + 20);
    const timer = setTimeout(() => {
      const now = Date.now();
      setNowMs(now);
      setController((prev) => stepNavigatorAvatarController(prev, latestSignalsRef.current, now));
    }, delay);
    return () => clearTimeout(timer);
  }, [presentation.nextWakeMs, controller]);

  return {
    state: presentation.state,
    mood: presentation.mood,
  };
}

function resolveWinkfoldMotion(
  state: AvatarState,
  still: boolean,
  pageHidden: boolean,
): WinkfoldAvatarMotion {
  if (still || pageHidden) return "off";
  if (state === "thinking" || state === "working" || state === "done") return "auto";
  return "hover";
}

export function NavigatorBotAvatar({
  avatar,
  leaderId,
  state = "idle",
  mood = "neutral",
  size = 32,
  followPointer = false,
  still = false,
  replayNonce,
  activeHover = false,
  className,
  testId,
}: NavigatorBotAvatarProps) {
  const [pageHidden, setPageHidden] = useState(
    () => typeof document !== "undefined" && document.visibilityState === "hidden",
  );

  const resolved = useMemo(() => parseNavigatorAvatar(avatar, leaderId), [avatar, leaderId]);
  const lightBody = isLightAvatarBodyColor(resolved.color);
  const wfMotion = resolveWinkfoldMotion(state, still, pageHidden);
  const interactive = !still && followPointer;
  const showBreathingRing = !still && (state === "thinking" || state === "working");
  const showStatusBadge = !still && size > 16 && (state === "waiting" || state === "blocked");
  const ringRadius = Math.max(5, Math.round(size * 0.28) + 2);
  const avatarRadius = Math.max(4, Math.round(size * 0.24));
  const celebrationKey = state === "done" ? `done-${replayNonce ?? 0}` : "steady";

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibility = () => {
      setPageHidden(document.visibilityState === "hidden");
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  return (
    <span
      data-testid={testId}
      data-avatar-id={resolved.avatarId}
      data-avatar-pack={resolved.pack}
      data-avatar-slug={resolved.slug}
      data-avatar-shape={resolved.avatarId}
      data-avatar-color={resolved.color}
      data-avatar-light-body={lightBody ? "true" : "false"}
      data-avatar-state={state}
      data-avatar-mood={mood}
      data-avatar-motion={wfMotion}
      {...(!interactive ? { "aria-hidden": true } : {})}
      style={{ width: size, height: size }}
      className={`relative inline-flex shrink-0 items-center justify-center select-none ${
        still ? "overflow-hidden pointer-events-none" : ""
      } ${lightBody ? "drop-shadow-[0_0_1px_rgba(15,23,42,0.45)]" : ""} ${className ?? ""}`}
    >
      {showBreathingRing ? (
        <span
          aria-hidden="true"
          data-avatar-ring={state}
          style={{
            borderRadius: ringRadius,
            ...(pageHidden ? { animationPlayState: "paused" } : {}),
          }}
          className={`xtwork-avatar-ring ${
            state === "working" ? "xtwork-avatar-ring-working" : "xtwork-avatar-ring-thinking"
          }`}
        />
      ) : null}
      <span
        key={celebrationKey}
        style={{ borderRadius: avatarRadius }}
        className={`relative inline-flex size-full items-center justify-center ${
          !still && state === "done" ? "xtwork-avatar-done-pop" : ""
        }`}
      >
        <WinkfoldAvatar
          avatar={resolved.avatarId}
          {...(resolved.customColor ? { colors: [resolved.customColor] } : {})}
          size={size}
          shape="squircle"
          motion={wfMotion}
          interactive={interactive}
          {...(state === "done"
            ? { reaction: "delight" as const }
            : interactive
              ? {}
              : { reaction: null })}
          title={false}
          embedStyles={true}
          {...(activeHover ? { "data-wf-active": "true" as const } : {})}
        />
        <span
          aria-hidden="true"
          style={{ borderRadius: avatarRadius }}
          className={`pointer-events-none absolute inset-0 ring-1 ring-inset ${
            lightBody
              ? "ring-black/[0.12] dark:ring-white/[0.14]"
              : "ring-black/[0.05] dark:ring-white/[0.08]"
          }`}
        />
      </span>
      {showStatusBadge ? (
        <span
          aria-hidden="true"
          data-avatar-status-badge={state}
          className={`pointer-events-none absolute -right-0.5 -bottom-0.5 rounded-full ring-2 ring-background ${
            size >= 36 ? "size-2.5" : "size-2"
          } ${state === "blocked" ? "bg-rose-500" : "bg-amber-500"}`}
        />
      ) : null}
    </span>
  );
}
