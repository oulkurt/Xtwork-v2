import { describe, expect, it } from "vite-plus/test";

import {
  buildWhisperInitialPrompt,
  normalizeXtworkSpeechLanguage,
  resolveNativeBiasingOptions,
  resolveSpeechModelDownloadUrls,
  resolveSpeechModelRepoId,
  resolveXtworkSpeechModel,
  XTWORK_DEFAULT_SPEECH_MODEL_ID,
  XTWORK_SPEECH_MODELS,
  XTWORK_VOICE_LARGE_ID,
  XTWORK_VOICE_MEDIUM_ID,
  XTWORK_VOICE_SMALL_ID,
} from "./xtworkVoiceCatalog.ts";
import { buildVoicePolishSystemPrompt, polishWithTeamGateway } from "./xtworkVoicePolish.ts";

describe("xtworkVoiceCatalog", () => {
  it("exposes exactly three zh/en tiers with medium recommended by default", () => {
    expect(XTWORK_SPEECH_MODELS.map((m) => m.id)).toEqual([
      XTWORK_VOICE_SMALL_ID,
      XTWORK_VOICE_MEDIUM_ID,
      XTWORK_VOICE_LARGE_ID,
    ]);
    expect(XTWORK_DEFAULT_SPEECH_MODEL_ID).toBe(XTWORK_VOICE_MEDIUM_ID);
    expect(XTWORK_SPEECH_MODELS.every((m) => m.languages.join(",") === "zh,en")).toBe(true);
    expect(XTWORK_SPEECH_MODELS.filter((m) => m.recommended).map((m) => m.id)).toEqual([
      XTWORK_VOICE_MEDIUM_ID,
    ]);
  });

  it("maps medium and large tiers to distinct filenames under the same Hugging Face repo", () => {
    const medium = resolveXtworkSpeechModel(XTWORK_VOICE_MEDIUM_ID)!;
    const large = resolveXtworkSpeechModel(XTWORK_VOICE_LARGE_ID)!;
    expect(resolveSpeechModelRepoId(medium)).toBe("handy-computer/Qwen3-ASR-0.6B-gguf");
    expect(resolveSpeechModelRepoId(large)).toBe("handy-computer/Qwen3-ASR-0.6B-gguf");
    expect(medium.filename).toBe("Qwen3-ASR-0.6B-Q4_K_M.gguf");
    expect(large.filename).toBe("Qwen3-ASR-0.6B-Q8_0.gguf");
  });

  it("orders hf-mirror before huggingface and prepends optional custom mirror", () => {
    const small = resolveXtworkSpeechModel(XTWORK_VOICE_SMALL_ID)!;
    expect(resolveSpeechModelDownloadUrls(small)).toEqual([
      `https://hf-mirror.com/handy-computer/whisper-small-gguf/resolve/${small.revision}/${small.filename}`,
      `https://huggingface.co/handy-computer/whisper-small-gguf/resolve/${small.revision}/${small.filename}`,
    ]);
    expect(
      resolveSpeechModelDownloadUrls(small, {
        XTWORK_VOICE_MIRROR_BASE_URL: "https://mirror.internal/hf/",
      }),
    ).toEqual([
      `https://mirror.internal/hf/handy-computer/whisper-small-gguf/resolve/${small.revision}/${small.filename}`,
      `https://hf-mirror.com/handy-computer/whisper-small-gguf/resolve/${small.revision}/${small.filename}`,
      `https://huggingface.co/handy-computer/whisper-small-gguf/resolve/${small.revision}/${small.filename}`,
    ]);
  });

  it("restricts language normalization to auto, zh, and en", () => {
    expect(normalizeXtworkSpeechLanguage("zh-CN")).toBe("zh");
    expect(normalizeXtworkSpeechLanguage("en-US")).toBe("en");
    expect(normalizeXtworkSpeechLanguage("ja")).toBe("auto");
    expect(normalizeXtworkSpeechLanguage("ko")).toBe("auto");
    expect(normalizeXtworkSpeechLanguage("de")).toBe("auto");
    expect(normalizeXtworkSpeechLanguage("es")).toBe("auto");
  });

  it("isolates Whisper family initialPrompt from Qwen3-ASR native vocabulary", () => {
    const whisperOpts = resolveNativeBiasingOptions({
      acceptsWhisperFamily: true,
      supportsVocabulary: true,
      translateToEnglish: false,
      customWords: ["CrommaCode", "MyGo"],
      language: "auto",
    });
    expect("family" in whisperOpts).toBe(true);
    expect("vocabulary" in whisperOpts).toBe(false);
    if ("family" in whisperOpts) {
      expect(whisperOpts.family.kind).toBe("whisper");
      expect(whisperOpts.family.initialPrompt).toContain("CrommaCode");
      expect(whisperOpts.family.initialPrompt).toContain("MyGo");
    }

    const qwenOpts = resolveNativeBiasingOptions({
      acceptsWhisperFamily: false,
      supportsVocabulary: true,
      translateToEnglish: false,
      customWords: ["CrommaCode", "MyGo"],
      language: "zh",
    });
    expect("vocabulary" in qwenOpts).toBe(true);
    expect("family" in qwenOpts).toBe(false);
    if ("vocabulary" in qwenOpts) {
      expect(qwenOpts.vocabulary).toEqual(["CrommaCode", "MyGo"]);
    }

    expect(buildWhisperInitialPrompt(["Vitest"], "en")).toContain("Terms: Vitest.");
  });
});

describe("xtworkVoicePolish", () => {
  it("routes official polish to xiaotong-work-team/deepseek-flash and applies custom aliases", async () => {
    let seenUrl = "";
    let seenToken = "";
    let seenModel = "";
    const result = await polishWithTeamGateway({
      transcript: "嗯那个帮我跑一下 my go 测试",
      customWords: [{ term: "MyGo", aliases: ["my go"] }],
      gateway: { port: 19999, gatewayToken: "secret-token" },
      fetchImpl: async (url, init) => {
        seenUrl = String(url);
        const headers = init?.headers as Record<string, string>;
        seenToken = headers["x-xtwork-gateway-token"] ?? "";
        const body = JSON.parse(String(init?.body)) as { model: string };
        seenModel = body.model;
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "帮我跑一下 my go 测试。" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    expect(seenUrl).toBe(
      "http://127.0.0.1:19999/c/xiaotong-work-team/openai-completions/chat/completions",
    );
    expect(seenToken).toBe("secret-token");
    expect(seenModel).toBe("deepseek-flash");
    expect(result).toEqual({ text: "帮我跑一下 MyGo 测试。", polished: true });
  });

  it("silently falls back to raw transcript when gateway is absent, offline, errors, or overflows", async () => {
    const noGateway = await polishWithTeamGateway({
      transcript: "原始语音文本",
      customWords: [],
      gateway: undefined,
    });
    expect(noGateway).toEqual({ text: "原始语音文本", polished: false });

    const offline = await polishWithTeamGateway({
      transcript: "原始语音文本",
      customWords: [],
      gateway: { port: 19999, gatewayToken: "tok" },
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    expect(offline).toEqual({ text: "原始语音文本", polished: false });

    const unauthorized = await polishWithTeamGateway({
      transcript: "原始语音文本",
      customWords: [],
      gateway: { port: 19999, gatewayToken: "tok" },
      fetchImpl: async () => new Response("{}", { status: 401 }),
    });
    expect(unauthorized).toEqual({ text: "原始语音文本", polished: false });

    const runaway = await polishWithTeamGateway({
      transcript: "短句",
      customWords: [],
      gateway: { port: 19999, gatewayToken: "tok" },
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ choices: [{ message: { content: "长".repeat(400) } }] }),
          { status: 200 },
        ),
    });
    expect(runaway).toEqual({ text: "短句", polished: false });
  });

  it("includes dictionary block in system prompt when terms are provided", () => {
    const prompt = buildVoicePolishSystemPrompt("", ["Qwen3-ASR", "Silero"]);
    expect(prompt).toContain("Qwen3-ASR、Silero");
  });
});
