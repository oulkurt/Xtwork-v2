import type { SpeechModel } from "./model.ts";

export type XtworkVoiceTier = "small" | "medium" | "large";

export type XtworkSpeechModel = SpeechModel & {
  readonly tier: XtworkVoiceTier;
  readonly repoId: string;
};

export const XTWORK_VOICE_SMALL_ID = "xtwork-voice-small";
export const XTWORK_VOICE_MEDIUM_ID = "xtwork-voice-medium";
export const XTWORK_VOICE_LARGE_ID = "xtwork-voice-large";
export const XTWORK_DEFAULT_SPEECH_MODEL_ID = XTWORK_VOICE_MEDIUM_ID;

const EMPTY_BENCHMARK: SpeechModel["benchmark"] = {
  accuracy: {
    zh: { grade: "A", errorPercent: 4.0 },
    en: { grade: "A", errorPercent: 8.0 },
  },
  secondsPer30s: {
    cpu: null,
    accelerated: null,
  },
};

export const XTWORK_SPEECH_MODELS: readonly XtworkSpeechModel[] = [
  {
    id: XTWORK_VOICE_SMALL_ID,
    tier: "small",
    repoId: "handy-computer/whisper-small-gguf",
    revision: "4afdc7942ecf1997f359deae48a63506b062eac4",
    name: "Whisper Small (Q4_K_M)",
    description: "体积小、下载快、低内存占用，支持中英双语。",
    filename: "whisper-small-Q4_K_M.gguf",
    size: 171_630_656,
    sha256: "b204d2005a3e5d4fe6153bd61e5e8b32e757ff7b017ac8f61c6f051c2f80e939",
    languages: ["zh", "en"],
    accuracy: 0,
    speed: 0,
    benchmark: EMPTY_BENCHMARK,
    recommended: false,
    supportsStreaming: false,
    supportsLanguageDetection: true,
    supportsTranslation: false,
  },
  {
    id: XTWORK_VOICE_MEDIUM_ID,
    tier: "medium",
    repoId: "handy-computer/Qwen3-ASR-0.6B-gguf",
    revision: "7e7c69a577fa2725dfedbe34b5e999336e30a19b",
    name: "Qwen3-ASR 0.6B (Q4_K_M)",
    description: "中英编程混读黄金甜点，兼顾速度与术语准确率。",
    filename: "Qwen3-ASR-0.6B-Q4_K_M.gguf",
    size: 589_560_480,
    sha256: "5b58f32a58ffa2c8783e0b0963485623e286e6272d953dfc9e28bc3447dee0c0",
    languages: ["zh", "en"],
    accuracy: 0,
    speed: 0,
    benchmark: EMPTY_BENCHMARK,
    recommended: true,
    supportsStreaming: false,
    supportsLanguageDetection: true,
    supportsTranslation: false,
  },
  {
    id: XTWORK_VOICE_LARGE_ID,
    tier: "large",
    repoId: "handy-computer/Qwen3-ASR-0.6B-gguf",
    revision: "7e7c69a577fa2725dfedbe34b5e999336e30a19b",
    name: "Qwen3-ASR 0.6B (Q8_0)",
    description: "8-bit 近无损量化，最高中英双语与专有词还原度。",
    filename: "Qwen3-ASR-0.6B-Q8_0.gguf",
    size: 850_423_456,
    sha256: "f081b2d5e23bd669d92cc331d722a8a0681943b8e6f34b48996fd5c319b5acd8",
    languages: ["zh", "en"],
    accuracy: 0,
    speed: 0,
    benchmark: EMPTY_BENCHMARK,
    recommended: false,
    supportsStreaming: false,
    supportsLanguageDetection: true,
    supportsTranslation: false,
  },
];

const LEGACY_MODEL_ID_MAP: Readonly<Record<string, string>> = {
  "handy-computer/whisper-small-gguf": XTWORK_VOICE_SMALL_ID,
  "handy-computer/Qwen3-ASR-0.6B-gguf": XTWORK_VOICE_MEDIUM_ID,
};

export function resolveXtworkSpeechModel(modelId: string): XtworkSpeechModel | undefined {
  const mappedId = LEGACY_MODEL_ID_MAP[modelId] ?? modelId;
  return XTWORK_SPEECH_MODELS.find((model) => model.id === mappedId);
}

export function resolveSpeechModelRepoId(model: {
  readonly id: string;
  readonly repoId?: string | undefined;
}): string {
  return model.repoId ?? model.id;
}

const DEFAULT_MIRROR_ORIGINS = ["https://hf-mirror.com", "https://huggingface.co"] as const;

function sanitizeMirrorBase(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

export function resolveSpeechModelDownloadUrls(
  model: {
    readonly id: string;
    readonly repoId?: string | undefined;
    readonly revision: string;
    readonly filename: string;
  },
  env: Readonly<Record<string, string | undefined>> = {},
): readonly string[] {
  const repoId = resolveSpeechModelRepoId(model);
  const customBase =
    sanitizeMirrorBase(env.XTWORK_VOICE_MIRROR_BASE_URL) ?? sanitizeMirrorBase(env.HF_ENDPOINT);
  const bases = customBase
    ? [customBase, ...DEFAULT_MIRROR_ORIGINS]
    : [...DEFAULT_MIRROR_ORIGINS];
  const uniqueBases = [...new Set(bases)];
  return uniqueBases.map(
    (base) => `${base}/${repoId}/resolve/${model.revision}/${model.filename}`,
  );
}

export function normalizeXtworkSpeechLanguage(language: string): "auto" | "zh" | "en" {
  const normalized = language.trim().toLowerCase();
  if (normalized === "zh" || normalized.startsWith("zh-") || normalized.startsWith("zh_")) {
    return "zh";
  }
  if (normalized === "en" || normalized.startsWith("en-") || normalized.startsWith("en_")) {
    return "en";
  }
  return "auto";
}

export function buildWhisperInitialPrompt(
  customWords: readonly string[],
  language: string,
): string {
  const normalizedLanguage = normalizeXtworkSpeechLanguage(language);
  const base =
    normalizedLanguage === "en"
      ? "Technical software engineering dictation in English."
      : "以下是简体中文与英文混合的技术开发语音输入，请使用简体中文标点与准确英文术语。";
  const terms: string[] = [];
  let charBudget = 120;
  for (const raw of customWords) {
    const term = raw.trim();
    if (!term || terms.includes(term)) continue;
    const cost = term.length + (terms.length > 0 ? 1 : 0);
    if (cost > charBudget) break;
    terms.push(term);
    charBudget -= cost;
  }
  if (terms.length === 0) return base;
  return normalizedLanguage === "en"
    ? `${base} Terms: ${terms.join(", ")}.`
    : `${base}常用术语：${terms.join("、")}。`;
}

export type NativeBiasingOptions =
  | { readonly vocabulary: readonly string[] }
  | { readonly family: { readonly kind: "whisper"; readonly initialPrompt: string } }
  | Record<string, never>;

export function resolveNativeBiasingOptions(input: {
  readonly acceptsWhisperFamily: boolean;
  readonly supportsVocabulary: boolean;
  readonly translateToEnglish: boolean;
  readonly customWords: readonly string[];
  readonly language: string;
}): NativeBiasingOptions {
  if (input.translateToEnglish) return {};
  if (input.acceptsWhisperFamily) {
    return {
      family: {
        kind: "whisper",
        initialPrompt: buildWhisperInitialPrompt(input.customWords, input.language),
      },
    };
  }
  if (input.supportsVocabulary && input.customWords.length > 0) {
    return { vocabulary: input.customWords };
  }
  return {};
}
