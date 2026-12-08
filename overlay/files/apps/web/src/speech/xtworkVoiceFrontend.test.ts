import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  beginVoiceAudioSession,
  hasWarmMicrophone,
  parkWarmMicrophone,
  releaseWarmMicrophone,
  resetVoiceAudioStateForTests,
  takeWarmMicrophone,
  WARM_MIC_IDLE_TIMEOUT_MS,
} from "./xtworkVoiceAudio";
import {
  captureCustomShortcut,
  formatVoiceUsageDuration,
  parseVoiceDictionaryText,
  readVoicePrefs,
  readVoiceUsage,
  recordVoiceFailure,
  recordVoiceNoSpeech,
  recordVoiceSuccess,
  resetVoiceUsage,
  shortcutPresetLabel,
  updateVoicePrefs,
  VOICE_PREFS_STORAGE_KEY,
  VOICE_USAGE_STORAGE_KEY,
} from "./xtworkVoicePrefs";
import {
  createVoiceTriggerMachine,
  DOUBLE_TAP_WINDOW_MS,
  HYBRID_HOLD_THRESHOLD_MS,
  matchesVoiceShortcut,
  SOLO_MODIFIER_GRACE_MS,
} from "./xtworkVoiceTrigger";

function installFakeWindow() {
  const storage = new Map<string, string>();
  const fakeWindow = {
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, value);
      },
      removeItem: (key: string) => {
        storage.delete(key);
      },
    },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    desktopBridge: undefined as unknown,
  };
  vi.stubGlobal("window", fakeWindow);
  return { fakeWindow, storage };
}

describe("xtworkVoicePrefs", () => {
  beforeEach(() => {
    installFakeWindow();
  });

  afterEach(() => {
    window.localStorage.removeItem(VOICE_PREFS_STORAGE_KEY);
    window.localStorage.removeItem(VOICE_USAGE_STORAGE_KEY);
    vi.unstubAllGlobals();
  });

  it("uses OS-aware shortcut defaults and labels", () => {
    expect(shortcutPresetLabel("single_modifier", "darwin")).toBe("右 ⌘");
    expect(shortcutPresetLabel("alt_space", "darwin")).toBe("⌥Space");
    expect(shortcutPresetLabel("secondary_shift_m", "darwin")).toBe("⌘⇧M");
    expect(shortcutPresetLabel("single_modifier", "win32")).toBe("右 Alt");
    expect(shortcutPresetLabel("alt_space", "win32")).toBe("Alt+Shift+Space");
    expect(shortcutPresetLabel("secondary_shift_m", "win32")).toBe("Ctrl+Shift+M");
    expect(shortcutPresetLabel("alt_space", "linux")).toBe("Alt+Shift+Space");
  });

  it("parses custom dictionary terms and aliases cleanly", () => {
    const parsed = parseVoiceDictionaryText(
      "CrommaCode, MyGo，Qwen3-ASR\nSilero = 希勒罗, silero vad\nCrommaCode",
    );
    expect(parsed).toEqual([
      { term: "CrommaCode", aliases: [] },
      { term: "MyGo", aliases: [] },
      { term: "Qwen3-ASR", aliases: [] },
      { term: "Silero", aliases: ["希勒罗", "silero vad"] },
    ]);
  });

  it("captures custom chords and rejects bare printable keys", () => {
    expect(
      captureCustomShortcut(
        { code: "KeyA", key: "a", altKey: false, ctrlKey: false, metaKey: false, shiftKey: false },
        "darwin",
      ),
    ).toBeNull();
    expect(
      captureCustomShortcut(
        { code: "KeyK", key: "k", altKey: true, ctrlKey: false, metaKey: false, shiftKey: true },
        "darwin",
      )?.label,
    ).toBe("⌥⇧K");
    expect(
      captureCustomShortcut(
        { code: "KeyK", key: "k", altKey: false, ctrlKey: true, metaKey: false, shiftKey: true },
        "win32",
      )?.label,
    ).toBe("Ctrl+Shift+K");
  });

  it("persists prefs and usage ledger with reset", () => {
    updateVoicePrefs({ language: "zh", polishEnabled: false, quickStart: true });
    expect(readVoicePrefs()).toMatchObject({
      language: "zh",
      polishEnabled: false,
      quickStart: true,
    });

    recordVoiceSuccess({
      durationMs: 2400,
      rawText: "原始文本",
      polishedText: "润色文本",
      polished: true,
      modelId: "xtwork-voice-medium",
    });
    recordVoiceNoSpeech(1100);
    recordVoiceFailure(500);
    const usage = readVoiceUsage();
    expect(usage.count).toBe(1);
    expect(usage.noSpeech).toBe(1);
    expect(usage.failed).toBe(1);
    expect(usage.polishedCount).toBe(1);
    expect(usage.totalTenths).toBe(40);
    expect(formatVoiceUsageDuration(usage.totalTenths)).toBe("4s");
    expect(usage.history).toHaveLength(1);
    expect(usage.history[0]?.tierLabel).toBe("中");

    resetVoiceUsage();
    expect(readVoiceUsage()).toMatchObject({ count: 0, noSpeech: 0, failed: 0, history: [] });
  });
});

describe("xtworkVoiceTrigger", () => {
  it("matches Win32/Linux Alt+Shift+Space and rejects bare Alt+Space", () => {
    expect(
      matchesVoiceShortcut(
        { code: "Space", key: " ", altKey: true, ctrlKey: false, metaKey: false, shiftKey: false },
        "alt_space",
        null,
        "win32",
      ),
    ).toBe(false);
    expect(
      matchesVoiceShortcut(
        { code: "Space", key: " ", altKey: true, ctrlKey: false, metaKey: false, shiftKey: true },
        "alt_space",
        null,
        "win32",
      ),
    ).toBe(true);
    expect(
      matchesVoiceShortcut(
        { code: "Space", key: " ", altKey: true, ctrlKey: false, metaKey: false, shiftKey: false },
        "alt_space",
        null,
        "darwin",
      ),
    ).toBe(true);
  });

  it("handles hybrid short tap hands-free lock and long hold release-to-stop", () => {
    let clock = 1000;
    let recording = false;
    const events: string[] = [];
    const machine = createVoiceTriggerMachine({
      getMode: () => "hybrid",
      getShortcut: () => "alt_space",
      getCustomShortcut: () => null,
      getPlatform: () => "darwin",
      isRecording: () => recording,
      isBusy: () => false,
      onStart: () => {
        recording = true;
        events.push("start");
      },
      onStop: () => {
        recording = false;
        events.push("stop");
      },
      onCancel: () => {
        recording = false;
        events.push("cancel");
      },
      now: () => clock,
    });

    const altSpace = {
      code: "Space",
      key: " ",
      altKey: true,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
    };
    machine.handleKeyDown(altSpace);
    clock += 150;
    machine.handleKeyUp(altSpace);
    expect(events).toEqual(["start"]);
    expect(recording).toBe(true);

    clock += 200;
    machine.handleKeyDown(altSpace);
    expect(events).toEqual(["start", "stop"]);
    expect(recording).toBe(false);

    clock += 200;
    machine.handleKeyDown(altSpace);
    clock += HYBRID_HOLD_THRESHOLD_MS + 50;
    machine.handleKeyUp(altSpace);
    expect(events).toEqual(["start", "stop", "start", "stop"]);
    machine.dispose();
  });

  it("aborts solo-modifier combo without starting recording", () => {
    vi.useFakeTimers();
    let recording = false;
    const events: string[] = [];
    const machine = createVoiceTriggerMachine({
      getMode: () => "hybrid",
      getShortcut: () => "single_modifier",
      getCustomShortcut: () => null,
      getPlatform: () => "darwin",
      isRecording: () => recording,
      isBusy: () => false,
      onStart: () => {
        recording = true;
        events.push("start");
      },
      onStop: () => {
        recording = false;
        events.push("stop");
      },
      onCancel: () => {
        recording = false;
        events.push("cancel");
      },
    });

    const rightMeta = {
      code: "MetaRight",
      key: "Meta",
      altKey: false,
      ctrlKey: false,
      metaKey: true,
      shiftKey: false,
    };
    machine.handleKeyDown(rightMeta);
    machine.handleKeyDown({
      code: "KeyC",
      key: "c",
      altKey: false,
      ctrlKey: false,
      metaKey: true,
      shiftKey: false,
    });
    vi.advanceTimersByTime(SOLO_MODIFIER_GRACE_MS + 20);
    machine.handleKeyUp(rightMeta);
    expect(events).toEqual([]);
    machine.dispose();
    vi.useRealTimers();
  });

  it("supports double_tap and Escape cancel", () => {
    let clock = 500;
    let recording = false;
    const events: string[] = [];
    const machine = createVoiceTriggerMachine({
      getMode: () => "double_tap",
      getShortcut: () => "secondary_shift_m",
      getCustomShortcut: () => null,
      getPlatform: () => "win32",
      isRecording: () => recording,
      isBusy: () => false,
      onStart: () => {
        recording = true;
        events.push("start");
      },
      onStop: () => {
        recording = false;
        events.push("stop");
      },
      onCancel: () => {
        recording = false;
        events.push("cancel");
      },
      now: () => clock,
    });

    const chord = {
      code: "KeyM",
      key: "M",
      altKey: false,
      ctrlKey: true,
      metaKey: false,
      shiftKey: true,
    };
    machine.handleKeyDown(chord);
    machine.handleKeyUp(chord);
    expect(events).toEqual([]);
    clock += DOUBLE_TAP_WINDOW_MS - 40;
    machine.handleKeyDown(chord);
    expect(events).toEqual(["start"]);
    machine.handleKeyDown({
      code: "Escape",
      key: "Escape",
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
    });
    expect(events).toEqual(["start", "cancel"]);
    machine.dispose();
  });
});

describe("xtworkVoiceAudio", () => {
  afterEach(() => {
    resetVoiceAudioStateForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("auto-releases warm standby microphone after 30 minutes of idle", () => {
    vi.useFakeTimers();
    const stopTrack = vi.fn();
    const closeCtx = vi.fn(async () => undefined);
    const disconnect = vi.fn();
    const closePort = vi.fn();
    const fakeHandle = {
      microphoneId: "mic-1",
      stream: {
        getTracks: () => [{ readyState: "live", stop: stopTrack, addEventListener: vi.fn() }],
      } as unknown as MediaStream,
      audioContext: { state: "running", close: closeCtx } as unknown as AudioContext,
      worklet: {
        disconnect,
        port: { onmessage: null, close: closePort },
      } as unknown as AudioWorkletNode,
    };

    parkWarmMicrophone(fakeHandle, true);
    expect(hasWarmMicrophone()).toBe(true);
    vi.advanceTimersByTime(WARM_MIC_IDLE_TIMEOUT_MS + 10);
    expect(hasWarmMicrophone()).toBe(false);
    expect(stopTrack).toHaveBeenCalledOnce();
    expect(closeCtx).toHaveBeenCalledOnce();
  });

  it("reuses parked warm handle on matching microphoneId and disposes on mismatch", () => {
    const stopTrack = vi.fn();
    const closeCtx = vi.fn(async () => undefined);
    const fakeHandle = {
      microphoneId: "mic-1",
      stream: {
        getTracks: () => [{ readyState: "live", stop: stopTrack, addEventListener: vi.fn() }],
      } as unknown as MediaStream,
      audioContext: { state: "running", close: closeCtx } as unknown as AudioContext,
      worklet: {
        disconnect: vi.fn(),
        port: { onmessage: null, close: vi.fn() },
      } as unknown as AudioWorkletNode,
    };

    parkWarmMicrophone(fakeHandle, true);
    const taken = takeWarmMicrophone("mic-1");
    expect(taken).toBe(fakeHandle);
    expect(stopTrack).not.toHaveBeenCalled();

    parkWarmMicrophone(fakeHandle, true);
    expect(takeWarmMicrophone("mic-2")).toBeNull();
    expect(stopTrack).toHaveBeenCalledOnce();
    releaseWarmMicrophone();
  });

  it("sequences earcon before mute and always unmutes on session end", async () => {
    const calls: string[] = [];
    const { fakeWindow } = installFakeWindow();
    fakeWindow.desktopBridge = {
      playVoiceEarcon: vi.fn(async (kind: string) => {
        calls.push(`earcon:${kind}`);
        return true;
      }),
      setVoiceAudioMuted: vi.fn(async (muted: boolean) => {
        calls.push(`mute:${muted}`);
        return true;
      }),
    };
    const end = await beginVoiceAudioSession({ soundCues: true, muteWhileRecording: true });
    expect(calls).toEqual(["earcon:start", "mute:true"]);
    await end();
    await end();
    expect(calls).toEqual(["earcon:start", "mute:true", "mute:false"]);
  });
});
