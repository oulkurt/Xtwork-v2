import type {
  XtworkVoiceCustomShortcut,
  XtworkVoicePlatform,
  XtworkVoiceShortcutPreset,
  XtworkVoiceTriggerMode,
} from "./xtworkVoicePrefs";

export const HYBRID_HOLD_THRESHOLD_MS = 400;
export const DOUBLE_TAP_WINDOW_MS = 320;
export const SOLO_MODIFIER_GRACE_MS = 90;

export interface VoiceKeyEventLike {
  readonly code: string;
  readonly key: string;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
  readonly repeat?: boolean;
}

const SOLO_MODIFIER_CODES = new Set([
  "MetaLeft",
  "MetaRight",
  "AltLeft",
  "AltRight",
  "ControlLeft",
  "ControlRight",
  "ShiftLeft",
  "ShiftRight",
]);

export function isSoloModifierShortcut(
  shortcut: XtworkVoiceShortcutPreset,
  customShortcut: XtworkVoiceCustomShortcut | null,
): boolean {
  if (shortcut === "single_modifier") return true;
  return shortcut === "custom" && customShortcut !== null && SOLO_MODIFIER_CODES.has(customShortcut.code);
}

export function matchesVoiceShortcut(
  event: VoiceKeyEventLike,
  shortcut: XtworkVoiceShortcutPreset,
  customShortcut: XtworkVoiceCustomShortcut | null,
  platform: XtworkVoicePlatform,
): boolean {
  if (shortcut === "none") return false;
  const isMac = platform === "darwin";
  if (shortcut === "single_modifier") {
    if (isMac) {
      return event.code === "MetaRight" && !event.altKey && !event.ctrlKey && !event.shiftKey;
    }
    return event.code === "AltRight" && !event.ctrlKey && !event.metaKey && !event.shiftKey;
  }
  if (shortcut === "alt_space") {
    if (isMac) {
      return (
        event.code === "Space" &&
        event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey
      );
    }
    return (
      event.code === "Space" &&
      event.altKey &&
      event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey
    );
  }
  if (shortcut === "secondary_shift_m") {
    if (isMac) {
      return (
        event.code === "KeyM" &&
        event.metaKey &&
        event.shiftKey &&
        !event.altKey &&
        !event.ctrlKey
      );
    }
    return (
      event.code === "KeyM" &&
      event.ctrlKey &&
      event.shiftKey &&
      !event.altKey &&
      !event.metaKey
    );
  }
  if (!customShortcut) return false;
  if (SOLO_MODIFIER_CODES.has(customShortcut.code)) {
    const otherAlt =
      customShortcut.code !== "AltLeft" && customShortcut.code !== "AltRight" && event.altKey;
    const otherCtrl =
      customShortcut.code !== "ControlLeft" &&
      customShortcut.code !== "ControlRight" &&
      event.ctrlKey;
    const otherMeta =
      customShortcut.code !== "MetaLeft" && customShortcut.code !== "MetaRight" && event.metaKey;
    const otherShift =
      customShortcut.code !== "ShiftLeft" && customShortcut.code !== "ShiftRight" && event.shiftKey;
    return event.code === customShortcut.code && !otherAlt && !otherCtrl && !otherMeta && !otherShift;
  }
  return (
    event.code === customShortcut.code &&
    event.altKey === customShortcut.altKey &&
    event.ctrlKey === customShortcut.ctrlKey &&
    event.metaKey === customShortcut.metaKey &&
    event.shiftKey === customShortcut.shiftKey
  );
}

function modifierKeysForChord(
  shortcut: XtworkVoiceShortcutPreset,
  customShortcut: XtworkVoiceCustomShortcut | null,
  platform: XtworkVoicePlatform,
): readonly string[] {
  const isMac = platform === "darwin";
  if (shortcut === "single_modifier") return [isMac ? "Meta" : "Alt"];
  if (shortcut === "alt_space") return isMac ? ["Alt"] : ["Alt", "Shift"];
  if (shortcut === "secondary_shift_m") return isMac ? ["Meta", "Shift"] : ["Control", "Shift"];
  if (shortcut === "custom" && customShortcut) {
    const keys: string[] = [];
    if (customShortcut.altKey) keys.push("Alt");
    if (customShortcut.ctrlKey) keys.push("Control");
    if (customShortcut.metaKey) keys.push("Meta");
    if (customShortcut.shiftKey) keys.push("Shift");
    return keys;
  }
  return [];
}

export interface VoiceTriggerMachineCallbacks {
  readonly getMode: () => XtworkVoiceTriggerMode;
  readonly getShortcut: () => XtworkVoiceShortcutPreset;
  readonly getCustomShortcut: () => XtworkVoiceCustomShortcut | null;
  readonly getPlatform: () => XtworkVoicePlatform;
  readonly isRecording: () => boolean;
  readonly isBusy: () => boolean;
  readonly onStart: () => void;
  readonly onStop: () => void;
  readonly onCancel: () => void;
  readonly now?: () => number;
  readonly setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
}

export interface VoiceTriggerMachine {
  readonly handleKeyDown: (event: VoiceKeyEventLike) => boolean;
  readonly handleKeyUp: (event: VoiceKeyEventLike) => boolean;
  readonly handleBlur: () => void;
  readonly dispose: () => void;
}

export function createVoiceTriggerMachine(
  callbacks: VoiceTriggerMachineCallbacks,
): VoiceTriggerMachine {
  const now = callbacks.now ?? (() => performance.now());
  const setTimer = callbacks.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = callbacks.clearTimer ?? ((id) => clearTimeout(id));

  let activePress: {
    readonly code: string;
    readonly modifiers: readonly string[];
    readonly startedAt: number;
    readonly mode: XtworkVoiceTriggerMode;
    readonly soloModifier: boolean;
    startedRecording: boolean;
    abortedByCombo: boolean;
  } | null = null;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  let lastTapAt = 0;

  const clearGrace = () => {
    if (graceTimer !== null) {
      clearTimer(graceTimer);
      graceTimer = null;
    }
  };

  const triggerStart = () => {
    if (!callbacks.isBusy() && !callbacks.isRecording()) {
      callbacks.onStart();
    }
  };

  const handleKeyDown = (event: VoiceKeyEventLike): boolean => {
    const shortcut = callbacks.getShortcut();
    const customShortcut = callbacks.getCustomShortcut();
    const platform = callbacks.getPlatform();

    if (event.key === "Escape") {
      if (activePress || graceTimer !== null || callbacks.isRecording() || callbacks.isBusy()) {
        clearGrace();
        activePress = null;
        lastTapAt = 0;
        callbacks.onCancel();
        return true;
      }
      return false;
    }

    if (activePress && activePress.soloModifier && event.code !== activePress.code) {
      activePress.abortedByCombo = true;
      if (!activePress.startedRecording) {
        clearGrace();
      } else {
        callbacks.onCancel();
      }
      return false;
    }

    if (!matchesVoiceShortcut(event, shortcut, customShortcut, platform)) {
      return false;
    }

    if (event.repeat) return true;

    const mode = callbacks.getMode();
    const soloModifier = isSoloModifierShortcut(shortcut, customShortcut);

    if (callbacks.isRecording()) {
      clearGrace();
      activePress = null;
      lastTapAt = 0;
      callbacks.onStop();
      return true;
    }

    if (callbacks.isBusy()) return true;

    if (mode === "double_tap") {
      const t = now();
      if (lastTapAt > 0 && t - lastTapAt <= DOUBLE_TAP_WINDOW_MS) {
        lastTapAt = 0;
        clearGrace();
        activePress = null;
        triggerStart();
        return true;
      }
      lastTapAt = t;
      activePress = {
        code: event.code,
        modifiers: modifierKeysForChord(shortcut, customShortcut, platform),
        startedAt: t,
        mode,
        soloModifier,
        startedRecording: false,
        abortedByCombo: false,
      };
      return true;
    }

    if (mode === "toggle") {
      if (soloModifier) {
        activePress = {
          code: event.code,
          modifiers: modifierKeysForChord(shortcut, customShortcut, platform),
          startedAt: now(),
          mode,
          soloModifier: true,
          startedRecording: false,
          abortedByCombo: false,
        };
        return true;
      }
      triggerStart();
      return true;
    }

    const press = {
      code: event.code,
      modifiers: modifierKeysForChord(shortcut, customShortcut, platform),
      startedAt: now(),
      mode,
      soloModifier,
      startedRecording: false,
      abortedByCombo: false,
    };
    activePress = press;

    if (soloModifier) {
      clearGrace();
      graceTimer = setTimer(() => {
        graceTimer = null;
        if (activePress === press && !press.abortedByCombo && !press.startedRecording) {
          press.startedRecording = true;
          triggerStart();
        }
      }, SOLO_MODIFIER_GRACE_MS);
    } else {
      press.startedRecording = true;
      triggerStart();
    }
    return true;
  };

  const handleKeyUp = (event: VoiceKeyEventLike): boolean => {
    const press = activePress;
    if (!press) return false;
    const matchesRelease = event.code === press.code || press.modifiers.includes(event.key);
    if (!matchesRelease) return false;

    clearGrace();
    activePress = null;

    if (press.abortedByCombo) {
      lastTapAt = 0;
      return false;
    }

    const elapsed = now() - press.startedAt;

    if (press.mode === "double_tap") {
      return true;
    }

    if (press.mode === "toggle") {
      if (press.soloModifier) triggerStart();
      return true;
    }

    if (press.mode === "push_to_talk") {
      if (press.startedRecording) {
        callbacks.onStop();
      }
      return true;
    }

    if (press.mode === "hybrid") {
      if (!press.startedRecording) {
        triggerStart();
        return true;
      }
      if (elapsed >= HYBRID_HOLD_THRESHOLD_MS) {
        callbacks.onStop();
      }
      return true;
    }

    return false;
  };

  const handleBlur = () => {
    const press = activePress;
    clearGrace();
    activePress = null;
    lastTapAt = 0;
    if (!press || press.abortedByCombo) return;
    if (press.mode === "push_to_talk" && press.startedRecording) {
      callbacks.onStop();
    } else if (
      press.mode === "hybrid" &&
      press.startedRecording &&
      now() - press.startedAt >= HYBRID_HOLD_THRESHOLD_MS
    ) {
      callbacks.onStop();
    }
  };

  const dispose = () => {
    clearGrace();
    activePress = null;
    lastTapAt = 0;
  };

  return { handleKeyDown, handleKeyUp, handleBlur, dispose };
}
