export const VOICE_EARCON_GUARD_MS = 80;
export const WARM_MIC_IDLE_TIMEOUT_MS = 30 * 60 * 1_000;

export interface WarmMicHandle {
  readonly microphoneId: string;
  readonly stream: MediaStream;
  readonly audioContext: AudioContext;
  readonly worklet: AudioWorkletNode;
}

let activeMuteCount = 0;
let warmHandle: WarmMicHandle | null = null;
let warmIdleTimer: ReturnType<typeof setTimeout> | null = null;
let unloadBound = false;

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function playWebAudioEarcon(kind: "start" | "stop"): void {
  if (typeof AudioContext === "undefined") return;
  try {
    const ctx = new AudioContext();
    const now = ctx.currentTime;
    const duration = kind === "start" ? 0.065 : 0.075;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(kind === "start" ? 620 : 760, now);
    osc.frequency.linearRampToValueAtTime(kind === "start" ? 880 : 520, now + duration);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.14, now + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + duration + 0.01);
    osc.onended = () => {
      void ctx.close().catch(() => undefined);
    };
  } catch {}
}

export async function playVoiceSoundCue(kind: "start" | "stop", enabled: boolean): Promise<void> {
  if (!enabled) return;
  const nativePlay = window.desktopBridge?.playVoiceEarcon;
  if (nativePlay) {
    const ok = await nativePlay(kind).catch(() => false);
    if (ok) return;
  }
  playWebAudioEarcon(kind);
}

export async function beginVoiceAudioSession(options: {
  readonly soundCues: boolean;
  readonly muteWhileRecording: boolean;
}): Promise<() => Promise<void>> {
  if (options.soundCues) {
    await playVoiceSoundCue("start", true);
    await sleepMs(VOICE_EARCON_GUARD_MS);
  }
  let acquiredMute = false;
  if (options.muteWhileRecording && window.desktopBridge?.setVoiceAudioMuted) {
    activeMuteCount += 1;
    acquiredMute = true;
    if (activeMuteCount === 1) {
      await window.desktopBridge.setVoiceAudioMuted(true).catch(() => false);
    }
  }
  let ended = false;
  return async () => {
    if (ended) return;
    ended = true;
    if (acquiredMute) {
      activeMuteCount = Math.max(0, activeMuteCount - 1);
      if (activeMuteCount === 0) {
        await window.desktopBridge?.setVoiceAudioMuted?.(false).catch(() => false);
      }
    }
  };
}

function clearWarmIdleTimer(): void {
  if (warmIdleTimer !== null) {
    clearTimeout(warmIdleTimer);
    warmIdleTimer = null;
  }
}

function disposeWarmHandle(handle: WarmMicHandle): void {
  try {
    handle.worklet.port.onmessage = null;
    handle.worklet.disconnect();
    handle.worklet.port.close();
  } catch {}
  try {
    handle.stream.getTracks().forEach((track) => track.stop());
  } catch {}
  void handle.audioContext.close().catch(() => undefined);
}

export function releaseWarmMicrophone(): void {
  clearWarmIdleTimer();
  const handle = warmHandle;
  warmHandle = null;
  if (handle) disposeWarmHandle(handle);
}

function bindUnloadRelease(): void {
  if (unloadBound || typeof window === "undefined") return;
  unloadBound = true;
  window.addEventListener("pagehide", releaseWarmMicrophone);
  window.addEventListener("beforeunload", releaseWarmMicrophone);
}

export function takeWarmMicrophone(microphoneId: string): WarmMicHandle | null {
  clearWarmIdleTimer();
  const handle = warmHandle;
  warmHandle = null;
  if (!handle) return null;
  const tracksLive = handle.stream.getTracks().some((track) => track.readyState === "live");
  if (
    handle.microphoneId !== microphoneId ||
    !tracksLive ||
    handle.audioContext.state === "closed"
  ) {
    disposeWarmHandle(handle);
    return null;
  }
  return handle;
}

export function parkWarmMicrophone(handle: WarmMicHandle, enabled: boolean): void {
  if (!enabled) {
    disposeWarmHandle(handle);
    return;
  }
  const tracksLive = handle.stream.getTracks().some((track) => track.readyState === "live");
  if (!tracksLive || handle.audioContext.state === "closed") {
    disposeWarmHandle(handle);
    return;
  }
  releaseWarmMicrophone();
  bindUnloadRelease();
  handle.worklet.port.onmessage = null;
  for (const track of handle.stream.getTracks()) {
    track.addEventListener(
      "ended",
      () => {
        if (warmHandle === handle) releaseWarmMicrophone();
      },
      { once: true },
    );
  }
  warmHandle = handle;
  warmIdleTimer = setTimeout(() => {
    if (warmHandle === handle) releaseWarmMicrophone();
  }, WARM_MIC_IDLE_TIMEOUT_MS);
}

export function hasWarmMicrophone(): boolean {
  return warmHandle !== null;
}

export function resetVoiceAudioStateForTests(): void {
  activeMuteCount = 0;
  releaseWarmMicrophone();
}
