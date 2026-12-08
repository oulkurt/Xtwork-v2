import { PrimaryConnectionTarget, type PreparedConnection } from "@t3tools/client-runtime/connection";
import { EnvironmentId, type EnvironmentSpeechModel } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { useVoiceTranscriptionDestination } from "../../speech/useEnvironmentSpeechInput";
import {
  readVoicePrefs,
  recordVoiceNoSpeech,
  recordVoiceSuccess,
  resetVoiceUsage,
  VOICE_PREFS_STORAGE_KEY,
  VOICE_USAGE_STORAGE_KEY,
} from "../../speech/xtworkVoicePrefs";
import { useEnvironmentScope } from "../../state/session";
import { XtworkVoiceSettingsPanel } from "./XtworkVoiceSettingsPanel";

vi.mock(import("../../speech/useEnvironmentSpeechInput"), { spy: true });
vi.mock(import("../../state/session"), { spy: true });

vi.mock("../../connection/runtime", async () => {
  const [rpc, { Atom }, Layer] = await Promise.all([
    import("@t3tools/client-runtime/rpc"),
    import("effect/reactivity"),
    import("effect/Layer"),
  ]);
  return {
    connectionAtomRuntime: Atom.runtime(
      Layer.mergeAll(rpc.layerRemoteHttpClient((input, init) => globalThis.fetch(input, init))),
    ),
  };
});

const THREE_TIER_MODELS: EnvironmentSpeechModel[] = [
  {
    id: "xtwork-voice-small",
    name: "Whisper Small (Q4_K_M)",
    description: "体积小、下载快、低内存占用，支持中英双语。",
    size: 171_630_656,
    languages: ["zh", "en"],
    accuracy: 0,
    speed: 0,
    recommended: false,
    supportsStreaming: false,
    supportsLanguageDetection: true,
    supportsTranslation: false,
    active: false,
    state: "downloadable",
  },
  {
    id: "xtwork-voice-medium",
    name: "Qwen3-ASR 0.6B (Q4_K_M)",
    description: "中英编程混读黄金甜点，兼顾速度与术语准确率。",
    size: 589_560_480,
    languages: ["zh", "en"],
    accuracy: 0,
    speed: 0,
    recommended: true,
    supportsStreaming: false,
    supportsLanguageDetection: true,
    supportsTranslation: false,
    active: false,
    state: "downloadable",
  },
  {
    id: "xtwork-voice-large",
    name: "Qwen3-ASR 0.6B (Q8_0)",
    description: "8-bit 近无损量化，最高中英双语与专有词还原度。",
    size: 850_423_456,
    languages: ["zh", "en"],
    accuracy: 0,
    speed: 0,
    recommended: false,
    supportsStreaming: false,
    supportsLanguageDetection: true,
    supportsTranslation: false,
    active: false,
    state: "downloadable",
  },
];

afterEach(() => {
  window.localStorage.removeItem(VOICE_PREFS_STORAGE_KEY);
  window.localStorage.removeItem(VOICE_USAGE_STORAGE_KEY);
  vi.restoreAllMocks();
});

it("renders 3 offline tiers, zh/en-only languages, polish, preferences, and usage ledger", async () => {
  const environmentId = EnvironmentId.make("voice-local");
  const target = new PrimaryConnectionTarget({
    environmentId,
    label: "Local",
    httpBaseUrl: window.location.origin,
    wsBaseUrl: window.location.origin.replace(/^http/, "ws"),
  });
  const prepared: PreparedConnection = {
    ...target,
    target,
    socketUrl: target.wsBaseUrl,
    httpAuthorization: null,
  };

  let modelsState = THREE_TIER_MODELS.map((m) => ({ ...m }));

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const pathname = new URL(rawUrl, window.location.origin).pathname;
    if (pathname === "/api/voice/models/download") {
      const bodyText =
        init?.body instanceof Uint8Array
          ? new TextDecoder().decode(init.body)
          : typeof init?.body === "string"
            ? init.body
            : input instanceof Request
              ? await input.clone().text()
              : "{}";
      const payload = JSON.parse(bodyText || "{}") as { modelId?: string };
      modelsState = modelsState.map((item) =>
        item.id === payload.modelId
          ? { ...item, state: "installed", active: true }
          : { ...item, active: false },
      );
      return Response.json({ models: modelsState });
    }
    if (pathname === "/api/voice/models") {
      return new Response(JSON.stringify({ models: modelsState }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (pathname === "/api/voice/status") {
      const active = modelsState.find((m) => m.active && m.state === "installed");
      return new Response(
        JSON.stringify({
          supported: true,
          state: active ? "ready" : "missing-model",
          modelId: active?.id ?? "xtwork-voice-medium",
          model: active?.name ?? "Qwen3-ASR 0.6B (Q4_K_M)",
          size: active?.size ?? 589_560_480,
          supportsStreaming: false,
          supportsBufferedStreaming: true,
          supportsModelLinking: true,
          supportsTranslation: false,
          languages: ["zh", "en"],
          supportsLanguageDetection: true,
          acceleration: "auto",
          benchmarkTier: "accelerated",
          modelUnloadTimeout: "min_15",
          gpuDevices: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  });

  vi.mocked(useVoiceTranscriptionDestination).mockReturnValue({
    environmentId,
    grantId: "local-offline",
    label: "Local",
    prepared,
    cloudProvider: undefined,
    cloudModel: undefined,
    offerFirstRunSetup: false,
  });
  vi.mocked(useEnvironmentScope).mockReturnValue(true);

  resetVoiceUsage();
  recordVoiceSuccess({
    durationMs: 3200,
    rawText: "嗯那个帮我跑一下 mygo 测试",
    polishedText: "帮我跑一下 MyGo 测试。",
    polished: true,
    modelId: "xtwork-voice-medium",
  });
  recordVoiceNoSpeech(900);

  const screen = await render(<XtworkVoiceSettingsPanel />);

  await expect.element(screen.getByText("小 · 轻量极速")).toBeVisible();
  await expect.element(screen.getByText("中 · 均衡推荐")).toBeVisible();
  await expect.element(screen.getByText("大 · 旗舰精度")).toBeVisible();
  await expect.element(screen.getByText("164 MB")).toBeVisible();
  await expect.element(screen.getByText("562 MB")).toBeVisible();
  await expect.element(screen.getByText("811 MB")).toBeVisible();

  await expect.element(screen.getByRole("radio", { name: "自动" })).toBeVisible();
  await expect.element(screen.getByRole("radio", { name: "中文" })).toBeVisible();
  await expect.element(screen.getByRole("radio", { name: "EN" })).toBeVisible();
  expect(document.body.textContent).not.toContain("日本語");
  expect(document.body.textContent).not.toContain("한국어");
  expect(document.body.textContent).not.toContain("OpenAI");
  expect(document.body.textContent).not.toContain("OpenRouter");

  const mediumRow = document.querySelector('[data-voice-tier="xtwork-voice-medium"]')!;
  const downloadBtn = mediumRow.querySelector("button")!;
  await userEvent.click(downloadBtn);
  await expect.element(screen.getByText("当前使用")).toBeVisible();

  await userEvent.click(screen.getByRole("radio", { name: "中文" }));
  expect(readVoicePrefs().language).toBe("zh");

  await userEvent.click(screen.getByRole("radio", { name: "双击免提" }));
  expect(readVoicePrefs().triggerMode).toBe("double_tap");

  await expect.element(screen.getByText("官方润色 · DeepSeek Flash")).toBeVisible();
  await expect.element(screen.getByText("最近识别（1）")).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: /最近识别/ }));
  await expect.element(screen.getByText("帮我跑一下 MyGo 测试。")).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "重置统计" }));
  await expect.element(screen.getByText("最近识别（0）")).toBeVisible();

  const editButtons = [...document.querySelectorAll("button")].filter(
    (btn) => btn.textContent?.trim() === "编辑",
  );
  await userEvent.click(editButtons[1]!);
  await expect.element(screen.getByText("编辑自定义词典")).toBeVisible();
  const dictTextarea = document.querySelector("textarea")!;
  await userEvent.fill(dictTextarea, "CrommaCode, MyGo");
  const saveButton = [...document.querySelectorAll("button")].find(
    (btn) => btn.textContent?.trim() === "保存",
  )!;
  saveButton.click();
  await vi.waitFor(() => {
    expect(readVoicePrefs().dictionaryText).toBe("CrommaCode, MyGo");
  });
  await expect.element(screen.getByText("2 词")).toBeVisible();
});
