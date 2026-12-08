import type { SpeechCustomWords } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

export type XtworkVoicePlatform = "darwin" | "win32" | "linux";
export type XtworkVoiceLanguage = "auto" | "zh" | "en";
export type XtworkVoiceShortcutPreset =
  | "single_modifier"
  | "alt_space"
  | "secondary_shift_m"
  | "custom"
  | "none";
export type XtworkVoiceTriggerMode = "hybrid" | "push_to_talk" | "double_tap" | "toggle";

export interface XtworkVoiceCustomShortcut {
  readonly code: string;
  readonly key: string;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
  readonly label: string;
}

export interface XtworkVoicePrefs {
  readonly language: XtworkVoiceLanguage;
  readonly inputDeviceId: string;
  readonly shortcut: XtworkVoiceShortcutPreset;
  readonly customShortcut: XtworkVoiceCustomShortcut | null;
  readonly triggerMode: XtworkVoiceTriggerMode;
  readonly polishEnabled: boolean;
  readonly polishRules: string;
  readonly dictionaryText: string;
  readonly muteWhileRecording: boolean;
  readonly quickStart: boolean;
  readonly soundCues: boolean;
}

export interface XtworkVoiceHistoryItem {
  readonly id: string;
  readonly timestampMs: number;
  readonly durationTenths: number;
  readonly rawText: string;
  readonly polishedText: string | null;
  readonly modelId: string;
  readonly tierLabel: string;
}

export interface XtworkVoiceUsage {
  readonly totalTenths: number;
  readonly count: number;
  readonly noSpeech: number;
  readonly failed: number;
  readonly polishedCount: number;
  readonly history: readonly XtworkVoiceHistoryItem[];
}

export const VOICE_PREFS_STORAGE_KEY = "xtwork:voice-prefs:v1";
export const VOICE_USAGE_STORAGE_KEY = "xtwork:voice-usage:v1";
const VOICE_HISTORY_LIMIT = 50;

const prefsListeners = new Set<() => void>();
const usageListeners = new Set<() => void>();

export function detectVoicePlatform(): XtworkVoicePlatform {
  if (typeof window !== "undefined") {
    const raw = window.desktopBridge?.getClientPlatform?.()?.toLowerCase();
    if (raw === "darwin" || raw === "macos") return "darwin";
    if (raw === "win32" || raw === "windows") return "win32";
    if (raw === "linux") return "linux";
  }
  if (typeof navigator !== "undefined") {
    const platform = `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`.toLowerCase();
    if (platform.includes("mac")) return "darwin";
    if (platform.includes("win")) return "win32";
  }
  return "linux";
}

export function defaultShortcutForPlatform(
  platform: XtworkVoicePlatform,
): XtworkVoiceShortcutPreset {
  return platform === "darwin" ? "alt_space" : "secondary_shift_m";
}

export function createDefaultVoicePrefs(
  platform: XtworkVoicePlatform = detectVoicePlatform(),
): XtworkVoicePrefs {
  return {
    language: "auto",
    inputDeviceId: "",
    shortcut: defaultShortcutForPlatform(platform),
    customShortcut: null,
    triggerMode: "hybrid",
    polishEnabled: true,
    polishRules: "",
    dictionaryText: "",
    muteWhileRecording: true,
    quickStart: false,
    soundCues: true,
  };
}

export const EMPTY_VOICE_USAGE: XtworkVoiceUsage = {
  totalTenths: 0,
  count: 0,
  noSpeech: 0,
  failed: 0,
  polishedCount: 0,
  history: [],
};

function sanitizeLanguage(value: unknown): XtworkVoiceLanguage {
  return value === "zh" || value === "en" || value === "auto" ? value : "auto";
}

function sanitizeShortcut(
  value: unknown,
  platform: XtworkVoicePlatform,
): XtworkVoiceShortcutPreset {
  if (
    value === "single_modifier" ||
    value === "alt_space" ||
    value === "secondary_shift_m" ||
    value === "custom" ||
    value === "none"
  ) {
    return value;
  }
  return defaultShortcutForPlatform(platform);
}

function sanitizeTriggerMode(value: unknown): XtworkVoiceTriggerMode {
  if (
    value === "hybrid" ||
    value === "push_to_talk" ||
    value === "double_tap" ||
    value === "toggle"
  ) {
    return value;
  }
  return "hybrid";
}

function sanitizeCustomShortcut(value: unknown): XtworkVoiceCustomShortcut | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.code !== "string" ||
    !record.code ||
    typeof record.key !== "string" ||
    typeof record.label !== "string" ||
    !record.label
  ) {
    return null;
  }
  return {
    code: record.code,
    key: record.key,
    altKey: record.altKey === true,
    ctrlKey: record.ctrlKey === true,
    metaKey: record.metaKey === true,
    shiftKey: record.shiftKey === true,
    label: record.label,
  };
}

function sanitizePrefs(
  raw: unknown,
  platform: XtworkVoicePlatform = detectVoicePlatform(),
): XtworkVoicePrefs {
  const defaults = createDefaultVoicePrefs(platform);
  if (typeof raw !== "object" || raw === null) return defaults;
  const record = raw as Record<string, unknown>;
  return {
    language: sanitizeLanguage(record.language),
    inputDeviceId: typeof record.inputDeviceId === "string" ? record.inputDeviceId : "",
    shortcut: sanitizeShortcut(record.shortcut, platform),
    customShortcut: sanitizeCustomShortcut(record.customShortcut),
    triggerMode: sanitizeTriggerMode(record.triggerMode),
    polishEnabled: typeof record.polishEnabled === "boolean" ? record.polishEnabled : true,
    polishRules: typeof record.polishRules === "string" ? record.polishRules : "",
    dictionaryText: typeof record.dictionaryText === "string" ? record.dictionaryText : "",
    muteWhileRecording:
      typeof record.muteWhileRecording === "boolean" ? record.muteWhileRecording : true,
    quickStart: typeof record.quickStart === "boolean" ? record.quickStart : false,
    soundCues: typeof record.soundCues === "boolean" ? record.soundCues : true,
  };
}

function sanitizeNonNegInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function sanitizeUsage(raw: unknown): XtworkVoiceUsage {
  if (typeof raw !== "object" || raw === null) return EMPTY_VOICE_USAGE;
  const record = raw as Record<string, unknown>;
  const rawHistory = Array.isArray(record.history) ? record.history : [];
  const history: XtworkVoiceHistoryItem[] = [];
  for (const entry of rawHistory) {
    if (typeof entry !== "object" || entry === null) continue;
    const item = entry as Record<string, unknown>;
    if (typeof item.rawText !== "string") continue;
    history.push({
      id: typeof item.id === "string" && item.id ? item.id : String(history.length + 1),
      timestampMs: sanitizeNonNegInt(item.timestampMs),
      durationTenths: sanitizeNonNegInt(item.durationTenths),
      rawText: item.rawText,
      polishedText: typeof item.polishedText === "string" ? item.polishedText : null,
      modelId: typeof item.modelId === "string" ? item.modelId : "",
      tierLabel: typeof item.tierLabel === "string" ? item.tierLabel : "",
    });
    if (history.length >= VOICE_HISTORY_LIMIT) break;
  }
  return {
    totalTenths: sanitizeNonNegInt(record.totalTenths),
    count: sanitizeNonNegInt(record.count),
    noSpeech: sanitizeNonNegInt(record.noSpeech),
    failed: sanitizeNonNegInt(record.failed),
    polishedCount: sanitizeNonNegInt(record.polishedCount),
    history,
  };
}

let cachedPrefsRaw: string | null | undefined;
let cachedPrefsSnapshot: XtworkVoicePrefs | undefined;
let cachedUsageRaw: string | null | undefined;
let cachedUsageSnapshot: XtworkVoiceUsage | undefined;

export function readVoicePrefs(): XtworkVoicePrefs {
  if (typeof window === "undefined") return createDefaultVoicePrefs("darwin");
  try {
    const raw = window.localStorage.getItem(VOICE_PREFS_STORAGE_KEY);
    if (raw === cachedPrefsRaw && cachedPrefsSnapshot) return cachedPrefsSnapshot;
    cachedPrefsRaw = raw;
    cachedPrefsSnapshot = raw ? sanitizePrefs(JSON.parse(raw)) : createDefaultVoicePrefs();
    return cachedPrefsSnapshot;
  } catch {
    return createDefaultVoicePrefs();
  }
}

export function updateVoicePrefs(
  patch: Partial<XtworkVoicePrefs> | ((current: XtworkVoicePrefs) => XtworkVoicePrefs),
): XtworkVoicePrefs {
  const current = readVoicePrefs();
  const next = sanitizePrefs(
    typeof patch === "function" ? patch(current) : { ...current, ...patch },
  );
  if (typeof window !== "undefined") {
    try {
      const serialized = JSON.stringify(next);
      window.localStorage.setItem(VOICE_PREFS_STORAGE_KEY, serialized);
      cachedPrefsRaw = serialized;
      cachedPrefsSnapshot = next;
    } catch {}
  } else {
    cachedPrefsSnapshot = next;
  }
  for (const listener of prefsListeners) listener();
  return next;
}

export function subscribeVoicePrefs(listener: () => void): () => void {
  prefsListeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === VOICE_PREFS_STORAGE_KEY) {
      cachedPrefsRaw = undefined;
      listener();
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("storage", onStorage);
  }
  return () => {
    prefsListeners.delete(listener);
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage);
    }
  };
}

export function useVoicePrefs(): XtworkVoicePrefs {
  return useSyncExternalStore(
    subscribeVoicePrefs,
    readVoicePrefs,
    () => createDefaultVoicePrefs("darwin"),
  );
}

export function readVoiceUsage(): XtworkVoiceUsage {
  if (typeof window === "undefined") return EMPTY_VOICE_USAGE;
  try {
    const raw = window.localStorage.getItem(VOICE_USAGE_STORAGE_KEY);
    if (raw === cachedUsageRaw && cachedUsageSnapshot) return cachedUsageSnapshot;
    cachedUsageRaw = raw;
    cachedUsageSnapshot = raw ? sanitizeUsage(JSON.parse(raw)) : EMPTY_VOICE_USAGE;
    return cachedUsageSnapshot;
  } catch {
    return EMPTY_VOICE_USAGE;
  }
}

function writeVoiceUsage(next: XtworkVoiceUsage): XtworkVoiceUsage {
  const sanitized = sanitizeUsage(next);
  if (typeof window !== "undefined") {
    try {
      const serialized = JSON.stringify(sanitized);
      window.localStorage.setItem(VOICE_USAGE_STORAGE_KEY, serialized);
      cachedUsageRaw = serialized;
      cachedUsageSnapshot = sanitized;
    } catch {}
  } else {
    cachedUsageSnapshot = sanitized;
  }
  for (const listener of usageListeners) listener();
  return sanitized;
}

export function subscribeVoiceUsage(listener: () => void): () => void {
  usageListeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === VOICE_USAGE_STORAGE_KEY) {
      cachedUsageRaw = undefined;
      listener();
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("storage", onStorage);
  }
  return () => {
    usageListeners.delete(listener);
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage);
    }
  };
}

export function useVoiceUsage(): XtworkVoiceUsage {
  return useSyncExternalStore(subscribeVoiceUsage, readVoiceUsage, () => EMPTY_VOICE_USAGE);
}

export function voiceTierLabelForModelId(modelId: string): string {
  if (modelId === "xtwork-voice-small") return "小";
  if (modelId === "xtwork-voice-medium") return "中";
  if (modelId === "xtwork-voice-large") return "大";
  return "端侧";
}

function toDurationTenths(durationMs: number): number {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return 0;
  return Math.max(1, Math.round(durationMs / 100));
}

export function recordVoiceSuccess(input: {
  readonly durationMs: number;
  readonly rawText: string;
  readonly polishedText: string | null;
  readonly polished: boolean;
  readonly modelId: string;
}): XtworkVoiceUsage {
  const current = readVoiceUsage();
  const durationTenths = toDurationTenths(input.durationMs);
  const item: XtworkVoiceHistoryItem = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    timestampMs: Date.now(),
    durationTenths,
    rawText: input.rawText,
    polishedText: input.polished ? input.polishedText : null,
    modelId: input.modelId,
    tierLabel: voiceTierLabelForModelId(input.modelId),
  };
  return writeVoiceUsage({
    totalTenths: current.totalTenths + durationTenths,
    count: current.count + 1,
    noSpeech: current.noSpeech,
    failed: current.failed,
    polishedCount: current.polishedCount + (input.polished ? 1 : 0),
    history: [item, ...current.history].slice(0, VOICE_HISTORY_LIMIT),
  });
}

export function recordVoiceNoSpeech(durationMs: number): XtworkVoiceUsage {
  const current = readVoiceUsage();
  return writeVoiceUsage({
    ...current,
    totalTenths: current.totalTenths + toDurationTenths(durationMs),
    noSpeech: current.noSpeech + 1,
  });
}

export function recordVoiceFailure(durationMs: number): XtworkVoiceUsage {
  const current = readVoiceUsage();
  return writeVoiceUsage({
    ...current,
    totalTenths: current.totalTenths + toDurationTenths(durationMs),
    failed: current.failed + 1,
  });
}

export function resetVoiceUsage(): XtworkVoiceUsage {
  return writeVoiceUsage(EMPTY_VOICE_USAGE);
}

export function formatVoiceUsageDuration(totalTenths: number): string {
  const totalSeconds = Math.round(Math.max(0, totalTenths) / 10);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

export function shortcutPresetLabel(
  preset: XtworkVoiceShortcutPreset,
  platform: XtworkVoicePlatform = detectVoicePlatform(),
  customShortcut: XtworkVoiceCustomShortcut | null = null,
): string {
  const isMac = platform === "darwin";
  switch (preset) {
    case "single_modifier":
      return isMac ? "右 ⌘" : "右 Alt";
    case "alt_space":
      return isMac ? "⌥Space" : "Alt+Shift+Space";
    case "secondary_shift_m":
      return isMac ? "⌘⇧M" : "Ctrl+Shift+M";
    case "custom":
      return customShortcut?.label ?? (isMac ? "⌥Space" : "Ctrl+Shift+M");
    case "none":
      return "关闭";
  }
}

export function activeShortcutLabel(
  prefs: Pick<XtworkVoicePrefs, "shortcut" | "customShortcut">,
  platform: XtworkVoicePlatform = detectVoicePlatform(),
): string | null {
  if (prefs.shortcut === "none") return null;
  return shortcutPresetLabel(prefs.shortcut, platform, prefs.customShortcut);
}

const IGNORED_CUSTOM_CODES = new Set([
  "Escape",
  "Enter",
  "NumpadEnter",
  "Tab",
  "Backspace",
  "Delete",
  "CapsLock",
]);

function formatKeyCodeDisplay(code: string, key: string): string {
  if (code === "Space") return "Space";
  if (code.startsWith("Key") && code.length === 4) return code.slice(3);
  if (code.startsWith("Digit") && code.length === 6) return code.slice(5);
  if (/^F\d{1,2}$/.test(code)) return code;
  if (code === "MetaRight") return "右 ⌘";
  if (code === "MetaLeft") return "左 ⌘";
  if (code === "AltRight") return "右 Alt";
  if (code === "AltLeft") return "左 Alt";
  if (code === "ControlRight") return "右 Ctrl";
  if (code === "ControlLeft") return "左 Ctrl";
  if (code === "ShiftRight") return "右 Shift";
  if (code === "ShiftLeft") return "左 Shift";
  return key.length === 1 ? key.toUpperCase() : code;
}

const MODIFIER_CODES = new Set([
  "MetaLeft",
  "MetaRight",
  "AltLeft",
  "AltRight",
  "ControlLeft",
  "ControlRight",
  "ShiftLeft",
  "ShiftRight",
]);

export function captureCustomShortcut(
  event: Pick<KeyboardEvent, "code" | "key" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey">,
  platform: XtworkVoicePlatform = detectVoicePlatform(),
): XtworkVoiceCustomShortcut | null {
  if (!event.code || IGNORED_CUSTOM_CODES.has(event.code)) return null;
  const isModifierKey = MODIFIER_CODES.has(event.code);
  const isFunctionKey = /^F\d{1,2}$/.test(event.code);
  const hasModifier = event.altKey || event.ctrlKey || event.metaKey || event.shiftKey;
  if (!isModifierKey && !isFunctionKey && !hasModifier) return null;

  const isMac = platform === "darwin";
  if (isModifierKey) {
    const label = formatKeyCodeDisplay(event.code, event.key);
    return {
      code: event.code,
      key: event.key,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      label,
    };
  }

  const parts: string[] = [];
  if (isMac) {
    if (event.ctrlKey) parts.push("⌃");
    if (event.altKey) parts.push("⌥");
    if (event.shiftKey) parts.push("⇧");
    if (event.metaKey) parts.push("⌘");
    parts.push(formatKeyCodeDisplay(event.code, event.key));
  } else {
    if (event.ctrlKey) parts.push("Ctrl");
    if (event.altKey) parts.push("Alt");
    if (event.shiftKey) parts.push("Shift");
    if (event.metaKey) parts.push("Win");
    parts.push(formatKeyCodeDisplay(event.code, event.key));
  }
  return {
    code: event.code,
    key: event.key,
    altKey: event.altKey,
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
    shiftKey: event.shiftKey,
    label: isMac ? parts.join("") : parts.join("+"),
  };
}

export function parseVoiceDictionaryText(raw: string): SpeechCustomWords {
  const seen = new Set<string>();
  const entries: Array<{ term: string; aliases: string[] }> = [];
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    const trimmedLine = line.trim();
    if (!trimmedLine) continue;
    const eqIndex = trimmedLine.indexOf("=");
    if (eqIndex > 0) {
      const term = trimmedLine.slice(0, eqIndex).replace(/\s+/g, " ").trim();
      const termKey = term.toLocaleLowerCase();
      if (!term || term.length > 50 || seen.has(termKey)) continue;
      seen.add(termKey);
      const aliases: string[] = [];
      for (const aliasRaw of trimmedLine.slice(eqIndex + 1).split(/[,，、;；]/)) {
        const alias = aliasRaw.replace(/\s+/g, " ").trim();
        const aliasKey = alias.toLocaleLowerCase();
        if (!alias || alias.length > 50 || seen.has(aliasKey)) continue;
        seen.add(aliasKey);
        aliases.push(alias);
        if (aliases.length >= 8) break;
      }
      entries.push({ term, aliases });
      if (entries.length >= 100) break;
      continue;
    }
    for (const piece of trimmedLine.split(/[,，、;；]/)) {
      const term = piece.replace(/\s+/g, " ").trim();
      const termKey = term.toLocaleLowerCase();
      if (!term || term.length > 50 || seen.has(termKey)) continue;
      seen.add(termKey);
      entries.push({ term, aliases: [] });
      if (entries.length >= 100) break;
    }
    if (entries.length >= 100) break;
  }
  return entries;
}
