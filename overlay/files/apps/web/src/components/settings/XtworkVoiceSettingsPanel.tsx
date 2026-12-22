import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  cancelEnvironmentSpeechModelDownload,
  downloadEnvironmentSpeechModel,
  getEnvironmentSpeechModels,
  getEnvironmentSpeechStatus,
  linkEnvironmentSpeechModels,
  removeEnvironmentSpeechModel,
  selectEnvironmentSpeechModel,
} from "@t3tools/client-runtime/voice-input";
import {
  AuthFilesystemReadScope,
  AuthSettingsWriteScope,
  DEFAULT_SPEECH_POST_PROCESSING_PROMPT,
  type EnvironmentSpeechModel,
  type EnvironmentSpeechStatus,
} from "@t3tools/contracts";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  FolderOpenIcon,
  KeyboardIcon,
  MicIcon,
  RefreshCwIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { listAudioInputs, type BrowserMicrophone } from "../../speech/browserMicrophones";
import { runEnvironmentSpeech } from "../../speech/runEnvironmentSpeech";
import { useVoiceTranscriptionDestination } from "../../speech/useEnvironmentSpeechInput";
import { playVoiceSoundCue, releaseWarmMicrophone } from "../../speech/xtworkVoiceAudio";
import {
  activeShortcutLabel,
  captureCustomShortcut,
  detectVoicePlatform,
  formatVoiceUsageDuration,
  parseVoiceDictionaryText,
  resetVoiceUsage,
  shortcutPresetLabel,
  updateVoicePrefs,
  useVoicePrefs,
  useVoiceUsage,
  type XtworkVoiceLanguage,
  type XtworkVoiceShortcutPreset,
  type XtworkVoiceTriggerMode,
} from "../../speech/xtworkVoicePrefs";
import { useEnvironmentScope } from "../../state/session";
import "../xtwork/xtworkMotion.css";
import { handleRovingKeyDown } from "../xtwork/useRovingTabIndex";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsPageContainer, SettingsSearchTarget } from "./settingsLayout";

interface TierMeta {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly fallbackSizeMb: number;
  readonly recommended?: boolean;
}

const TIER_CATALOG: readonly TierMeta[] = [
  {
    id: "xtwork-voice-small",
    title: "小 · 轻量极速",
    subtitle: "Whisper Small (Q4_K_M · 244M) — 体积小、下载快、低内存占用，支持中英双语。",
    fallbackSizeMb: 164,
  },
  {
    id: "xtwork-voice-medium",
    title: "中 · 均衡推荐",
    subtitle: "Qwen3-ASR 0.6B (Q4_K_M · 600M) — 中英编程混读黄金甜点，兼顾速度与术语准确率。",
    fallbackSizeMb: 562,
    recommended: true,
  },
  {
    id: "xtwork-voice-large",
    title: "大 · 旗舰精度",
    subtitle: "Qwen3-ASR 0.6B (Q8_0 · 600M) — 8-bit 近无损量化，最高中英双语与专有词还原度。",
    fallbackSizeMb: 811,
  },
];

const LANGUAGE_OPTIONS: ReadonlyArray<{ readonly value: XtworkVoiceLanguage; readonly label: string }> = [
  { value: "auto", label: "自动" },
  { value: "zh", label: "中文" },
  { value: "en", label: "EN" },
];

const TRIGGER_MODES: ReadonlyArray<{
  readonly value: XtworkVoiceTriggerMode;
  readonly label: string;
  readonly description: string;
}> = [
  {
    value: "hybrid",
    label: "智能混合（推荐）",
    description: "按住说话、松手即停；轻点一下（<0.4 秒）锁定免提，再按一次结束。",
  },
  {
    value: "push_to_talk",
    label: "仅长按说话",
    description: "按住快捷键持续录音，松手立即停止并转写。",
  },
  {
    value: "double_tap",
    label: "双击免提",
    description: "快速连按两次快捷键进入免提录音，再按一次结束。",
  },
  {
    value: "toggle",
    label: "单击开关",
    description: "按一下开始录音，再按一下停止并转写。",
  },
];

const SHORTCUT_PRESETS: readonly XtworkVoiceShortcutPreset[] = [
  "single_modifier",
  "alt_space",
  "secondary_shift_m",
  "none",
];

type MicPermissionState = "granted" | "denied" | "prompt" | "unknown";

function formatVoiceError(error: unknown, fallback: string): string {
  return thrownErrorMessage(error) || fallback;
}

function formatSizeMb(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

function formatHistoryTime(timestampMs: number): string {
  try {
    const date = new Date(timestampMs);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  } catch {
    return "";
  }
}

async function probeMicPermission(devices: readonly BrowserMicrophone[]): Promise<MicPermissionState> {
  const nativeCheck = window.desktopBridge?.getMicrophonePermissionStatus;
  if (nativeCheck) {
    const status = await nativeCheck().catch(() => "unknown");
    if (status === "granted") return "granted";
    if (status === "denied") return "denied";
    if (status === "not-determined") return "prompt";
  }
  if (typeof navigator !== "undefined" && navigator.permissions?.query) {
    try {
      const result = await navigator.permissions.query({
        name: "microphone" as PermissionName,
      });
      if (result.state === "granted") return "granted";
      if (result.state === "denied") return "denied";
      if (result.state === "prompt") return "prompt";
    } catch {}
  }
  if (devices.some((device) => device.label.trim().length > 0)) {
    return "granted";
  }
  return "unknown";
}

function SectionHeading({
  title,
  action,
}: {
  readonly title: string;
  readonly action?: React.ReactNode;
}) {
  return (
    <div className="mb-2 flex items-center justify-between gap-2 px-0.5">
      <h2 className="text-xs font-medium tracking-wide text-muted-foreground">{title}</h2>
      {action}
    </div>
  );
}

export function XtworkVoiceSettingsPanel() {
  const platform = detectVoicePlatform();
  const prefs = useVoicePrefs();
  const usage = useVoiceUsage();
  const destination = useVoiceTranscriptionDestination();
  const prepared = destination.prepared;
  const canManageModels = useEnvironmentScope(destination.environmentId, AuthSettingsWriteScope);
  const canLinkLocalModels = useEnvironmentScope(
    destination.environmentId,
    AuthFilesystemReadScope,
  );

  const [models, setModels] = useState<readonly EnvironmentSpeechModel[]>([]);
  const [status, setStatus] = useState<EnvironmentSpeechStatus | null>(null);
  const [loadingCatalog, setLoadingCatalog] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [busyModelId, setBusyModelId] = useState<string | null>(null);

  const [microphones, setMicrophones] = useState<readonly BrowserMicrophone[]>([]);
  const [micPermission, setMicPermission] = useState<MicPermissionState>("unknown");
  const [loadingMics, setLoadingMics] = useState(false);

  const [capturingShortcut, setCapturingShortcut] = useState(false);
  const [rulesDialogOpen, setRulesDialogOpen] = useState(false);
  const [rulesDraft, setRulesDraft] = useState("");
  const [dictDialogOpen, setDictDialogOpen] = useState(false);
  const [dictDraft, setDictDraft] = useState("");
  const [linkDialogOpen, setLinkDialogOpen] = useState(false);
  const [linkPath, setLinkPath] = useState("");
  const [linking, setLinking] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [removeArmedModelId, setRemoveArmedModelId] = useState<string | null>(null);
  const [rulesDiscardArmed, setRulesDiscardArmed] = useState(false);
  const [dictDiscardArmed, setDictDiscardArmed] = useState(false);
  const removeArmTimerRef = useRef<number | null>(null);
  const rulesBaselineRef = useRef("");
  const dictBaselineRef = useRef("");

  useEffect(() => {
    return () => {
      if (removeArmTimerRef.current !== null) {
        window.clearTimeout(removeArmTimerRef.current);
        removeArmTimerRef.current = null;
      }
    };
  }, []);

  const armModelRemoval = (modelId: string) => {
    if (removeArmTimerRef.current !== null) {
      window.clearTimeout(removeArmTimerRef.current);
    }
    setRemoveArmedModelId(modelId);
    removeArmTimerRef.current = window.setTimeout(() => {
      setRemoveArmedModelId((current) => (current === modelId ? null : current));
      removeArmTimerRef.current = null;
    }, 3000);
  };

  const disarmModelRemoval = () => {
    if (removeArmTimerRef.current !== null) {
      window.clearTimeout(removeArmTimerRef.current);
      removeArmTimerRef.current = null;
    }
    setRemoveArmedModelId(null);
  };

  const openRulesDialog = () => {
    const initial = prefs.polishRules || DEFAULT_SPEECH_POST_PROCESSING_PROMPT;
    rulesBaselineRef.current = initial;
    setRulesDraft(initial);
    setRulesDiscardArmed(false);
    setRulesDialogOpen(true);
  };

  const openDictDialog = () => {
    const initial = prefs.dictionaryText;
    dictBaselineRef.current = initial;
    setDictDraft(initial);
    setDictDiscardArmed(false);
    setDictDialogOpen(true);
  };

  const forceCloseRulesDialog = () => {
    setRulesDialogOpen(false);
    setRulesDiscardArmed(false);
  };

  const forceCloseDictDialog = () => {
    setDictDialogOpen(false);
    setDictDiscardArmed(false);
  };

  const requestCloseRulesDialog = () => {
    if (!rulesDialogOpen) return;
    if (rulesDiscardArmed || rulesDraft === rulesBaselineRef.current) {
      forceCloseRulesDialog();
      return;
    }
    setRulesDiscardArmed(true);
  };

  const requestCloseDictDialog = () => {
    if (!dictDialogOpen) return;
    if (dictDiscardArmed || dictDraft === dictBaselineRef.current) {
      forceCloseDictDialog();
      return;
    }
    setDictDiscardArmed(true);
  };

  const refreshCatalog = useStableCallback(async (silent = false) => {
    if (!prepared) return;
    if (!silent) setLoadingCatalog(true);
    try {
      const [modelsResult, statusResult] = await Promise.all([
        runEnvironmentSpeech(getEnvironmentSpeechModels(prepared)),
        runEnvironmentSpeech(getEnvironmentSpeechStatus(prepared)),
      ]);
      setModels(modelsResult.models);
      setStatus(statusResult);
      setCatalogError(null);
    } catch (error) {
      if (!silent) {
        setCatalogError(formatVoiceError(error, "无法读取本地语音模型状态"));
      }
    } finally {
      if (!silent) setLoadingCatalog(false);
    }
  });

  const refreshMicrophones = useStableCallback(async () => {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) return;
    setLoadingMics(true);
    try {
      const list = await listAudioInputs();
      const filtered = list.filter(
        (device) =>
          device.deviceId !== "" &&
          device.deviceId !== "default" &&
          device.deviceId !== "communications",
      );
      setMicrophones(filtered);
      setMicPermission(await probeMicPermission(list));
    } catch {
      setMicrophones([]);
    } finally {
      setLoadingMics(false);
    }
  });

  useEffect(() => {
    void refreshCatalog(false);
  }, [prepared, refreshCatalog]);

  useEffect(() => {
    void refreshMicrophones();
    const mediaDevices = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
    const onDeviceChange = () => void refreshMicrophones();
    mediaDevices?.addEventListener?.("devicechange", onDeviceChange);
    return () => mediaDevices?.removeEventListener?.("devicechange", onDeviceChange);
  }, [refreshMicrophones]);

  const hasActiveDownload = models.some(
    (model) => model.state === "downloading" || model.state === "verifying",
  );

  useEffect(() => {
    if (!prepared || !hasActiveDownload) return;
    const timer = window.setInterval(() => {
      void refreshCatalog(true);
    }, 600);
    return () => window.clearInterval(timer);
  }, [prepared, hasActiveDownload, refreshCatalog]);

  useEffect(() => {
    if (!capturingShortcut) return;
    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.code === "Escape") {
        setCapturingShortcut(false);
        return;
      }
      const captured = captureCustomShortcut(event, platform);
      if (!captured) return;
      updateVoicePrefs({ shortcut: "custom", customShortcut: captured });
      setCapturingShortcut(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [capturingShortcut, platform]);

  const handleDownloadModel = async (modelId: string) => {
    if (!prepared || !canManageModels) return;
    setBusyModelId(modelId);
    setModels((prev) =>
      prev.map((item) =>
        item.id === modelId ? { ...item, state: "downloading", downloaded: 0 } : item,
      ),
    );
    try {
      const result = await runEnvironmentSpeech(downloadEnvironmentSpeechModel(prepared, modelId));
      setModels(result.models);
      const nextStatus = await runEnvironmentSpeech(getEnvironmentSpeechStatus(prepared));
      setStatus(nextStatus);
      const installed = result.models.find((m) => m.id === modelId && m.state === "installed");
      if (installed) {
        toastManager.add({
          type: "success",
          title: "离线语音模型已就绪",
          description: `${installed.name} 下载并校验完成。`,
        });
      }
    } catch (error) {
      toastManager.add({
        type: "error",
        title: "模型下载失败",
        description: formatVoiceError(error, "请检查网络连接后重试。"),
      });
      await refreshCatalog(true);
    } finally {
      setBusyModelId(null);
    }
  };

  const handleCancelDownload = async (modelId: string) => {
    if (!prepared || !canManageModels) return;
    try {
      const result = await runEnvironmentSpeech(
        cancelEnvironmentSpeechModelDownload(prepared, modelId),
      );
      setModels(result.models);
    } catch {}
  };

  const handleSelectModel = async (modelId: string) => {
    if (!prepared || !canManageModels) return;
    setBusyModelId(modelId);
    try {
      const result = await runEnvironmentSpeech(selectEnvironmentSpeechModel(prepared, modelId));
      setModels(result.models);
      const nextStatus = await runEnvironmentSpeech(getEnvironmentSpeechStatus(prepared));
      setStatus(nextStatus);
    } catch (error) {
      toastManager.add({
        type: "error",
        title: "切换模型失败",
        description: formatVoiceError(error, "无法切换该语音模型。"),
      });
    } finally {
      setBusyModelId(null);
    }
  };

  const handleRemoveModel = async (modelId: string) => {
    if (!prepared || !canManageModels) return;
    setBusyModelId(modelId);
    try {
      const result = await runEnvironmentSpeech(removeEnvironmentSpeechModel(prepared, modelId));
      setModels(result.models);
      const nextStatus = await runEnvironmentSpeech(getEnvironmentSpeechStatus(prepared));
      setStatus(nextStatus);
    } catch (error) {
      toastManager.add({
        type: "error",
        title: "删除模型失败",
        description: formatVoiceError(error, "无法移除该模型文件。"),
      });
    } finally {
      setBusyModelId(null);
    }
  };

  const handleRequestMicAccess = async () => {
    if (micPermission === "denied") {
      const opened = await window.desktopBridge?.openSystemSettings("microphone").catch(() => false);
      if (!opened) {
        toastManager.add({
          type: "info",
          title: "请在系统隐私设置中开启麦克风权限",
          description: "开启后点击刷新按钮即可识别麦克风设备。",
        });
      }
      return;
    }
    try {
      if (window.desktopBridge?.requestMicrophonePermission) {
        const result = await window.desktopBridge.requestMicrophonePermission();
        if (result === "denied") {
          setMicPermission("denied");
          return;
        }
      }
      if (navigator.mediaDevices?.getUserMedia) {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach((track) => track.stop());
      }
      await refreshMicrophones();
    } catch {
      setMicPermission("denied");
      toastManager.add({
        type: "warning",
        title: "未获得麦克风权限",
        description: "点击徽章可前往系统隐私设置授权。",
      });
    }
  };

  const handleLinkLocalModels = async () => {
    if (!prepared || !linkPath.trim()) return;
    setLinking(true);
    try {
      const result = await runEnvironmentSpeech(
        linkEnvironmentSpeechModels(prepared, linkPath.trim()),
      );
      setModels(result.models);
      const nextStatus = await runEnvironmentSpeech(getEnvironmentSpeechStatus(prepared));
      setStatus(nextStatus);
      setLinkDialogOpen(false);
      setLinkPath("");
      toastManager.add({
        type: "success",
        title: "本地模型已导入",
        description: "已校验 SHA-256 并链接到端侧语音目录。",
      });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: "未找到匹配的 GGUF 模型",
        description: formatVoiceError(error, "请确认文件为官方三档模型之一且完整无损坏。"),
      });
    } finally {
      setLinking(false);
    }
  };

  const handleBrowseLocalFolder = async () => {
    const picked = await window.desktopBridge?.pickFolder().catch(() => null);
    if (picked) setLinkPath(picked);
  };

  const activeInstalledModel = models.find((m) => m.active && m.state === "installed");
  const activeTierMeta = activeInstalledModel
    ? TIER_CATALOG.find((tier) => tier.id === activeInstalledModel.id)
    : undefined;
  const anyInstalled = models.some((m) => m.state === "installed");
  const currentTriggerInfo =
    TRIGGER_MODES.find((item) => item.value === prefs.triggerMode) ?? TRIGGER_MODES[0]!;
  const dictionaryCount = parseVoiceDictionaryText(prefs.dictionaryText).length;
  const shortcutDisplay = activeShortcutLabel(prefs, platform) ?? "关闭";

  return (
    <SettingsPageContainer>
      <div className="space-y-6 pb-8">
        <SettingsSearchTarget id="speech-models">
          <SectionHeading title="端侧离线模型" />
          <SettingsGroup>
            <div
              className={cn(
                "flex items-center gap-2.5 rounded-t-xl px-4 py-3 text-xs font-medium",
                activeInstalledModel
                  ? "bg-emerald-500/10 text-emerald-900 dark:text-emerald-200"
                  : "bg-amber-500/12 text-amber-950 dark:text-amber-100",
              )}
            >
              <MicIcon className="size-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <span>
                {activeInstalledModel
                  ? `当前已启用：${activeTierMeta?.title ?? activeInstalledModel.name}，可在任意输入框一键语音输入。`
                  : "先下载下方任意一档模型（小 / 中 / 大），下载完成即可在输入框一键语音输入。"}
              </span>
            </div>

            {status && !status.supported ? (
              <div className="px-4 py-3 text-xs text-destructive">{status.reason}</div>
            ) : null}

            {catalogError ? (
              <div className="flex items-center justify-between gap-3 px-4 py-3 text-xs text-destructive">
                <span>{catalogError}</span>
                <Button size="xs" variant="outline" onClick={() => void refreshCatalog(false)}>
                  重试
                </Button>
              </div>
            ) : null}

            {TIER_CATALOG.map((tier) => {
              const remote = models.find((item) => item.id === tier.id);
              const state = remote?.state ?? "downloadable";
              const sizeLabel = remote ? formatSizeMb(remote.size) : `${tier.fallbackSizeMb} MB`;
              const downloaded = remote?.downloaded ?? 0;
              const total = remote?.size ?? tier.fallbackSizeMb * 1024 * 1024;
              const percent = total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : 0;
              const isBusy = busyModelId === tier.id;
              const emphasizeDownload = !anyInstalled && tier.recommended === true;

              return (
                <div
                  key={tier.id}
                  data-voice-tier={tier.id}
                  className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-foreground">{tier.title}</span>
                      <span className="xtwork-tabular rounded-md bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                        {sizeLabel}
                      </span>
                      {tier.recommended ? (
                        <span className="rounded-full bg-sky-500/15 px-2 py-0.5 text-[11px] font-medium text-sky-700 dark:text-sky-300">
                          推荐
                        </span>
                      ) : null}
                      {remote?.active && state === "installed" ? (
                        <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                          当前使用
                        </span>
                      ) : null}
                    </div>
                    <p className="text-xs leading-relaxed text-muted-foreground">{tier.subtitle}</p>
                    {state === "downloading" || state === "verifying" ? (
                      <div className="space-y-1 pt-1">
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                          <div
                            className="h-full bg-primary motion-safe:transition-[width] duration-200"
                            style={{ width: `${state === "verifying" ? 100 : percent}%` }}
                          />
                        </div>
                        <p className="xtwork-tabular text-[11px] text-muted-foreground">
                          {state === "verifying" ? "校验 SHA-256…" : `下载中 ${percent}%`}
                        </p>
                      </div>
                    ) : null}
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    {state === "downloading" || state === "verifying" ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!canManageModels}
                        onClick={() => void handleCancelDownload(tier.id)}
                      >
                        <XIcon className="size-3.5" />
                        取消
                      </Button>
                    ) : state === "installed" ? (
                      <>
                        {!remote?.active ? (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={!canManageModels || isBusy}
                            onClick={() => void handleSelectModel(tier.id)}
                          >
                            使用
                          </Button>
                        ) : null}
                        {removeArmedModelId === tier.id ? (
                          <Button
                            size="sm"
                            variant="destructive"
                            aria-label={`确认删除 ${tier.title}`}
                            disabled={!canManageModels || isBusy}
                            onClick={() => {
                              disarmModelRemoval();
                              void handleRemoveModel(tier.id);
                            }}
                          >
                            <Trash2Icon className="size-3.5" />
                            确认删除
                          </Button>
                        ) : (
                          <Button
                            size="icon-sm"
                            variant="ghost"
                            aria-label={`删除 ${tier.title}`}
                            disabled={!canManageModels || isBusy}
                            onClick={() => armModelRemoval(tier.id)}
                          >
                            <Trash2Icon className="size-3.5 text-muted-foreground" />
                          </Button>
                        )}
                      </>
                    ) : (
                      <Button
                        size="sm"
                        variant={emphasizeDownload ? "default" : "outline"}
                        disabled={
                          !prepared ||
                          !canManageModels ||
                          loadingCatalog ||
                          hasActiveDownload ||
                          isBusy
                        }
                        onClick={() => void handleDownloadModel(tier.id)}
                      >
                        <DownloadIcon className="size-3.5" />
                        下载
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}

            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-[11px] text-muted-foreground">
              <span>优先通过 hf-mirror 镜像下载，失败自动回退 Hugging Face，全程 SHA-256 校验。</span>
              {canLinkLocalModels ? (
                <button
                  type="button"
                  className="inline-flex items-center gap-1 font-medium text-foreground/80 underline-offset-4 hover:text-foreground hover:underline"
                  onClick={() => setLinkDialogOpen(true)}
                >
                  <FolderOpenIcon className="size-3" />
                  导入本地 GGUF
                </button>
              ) : null}
            </div>
          </SettingsGroup>
        </SettingsSearchTarget>

        <div>
          <SectionHeading title="基础" />
          <SettingsGroup>
            <SettingsSearchTarget id="speech-language">
              <div className="space-y-2.5 px-4 py-3.5">
                <div className="space-y-0.5">
                  <div className="text-sm font-medium text-foreground">语言</div>
                  <p className="text-xs text-muted-foreground">
                    自动识别当前语音；指定语言可减少中英混读误判。
                  </p>
                </div>
                <div
                  role="radiogroup"
                  aria-label="语音识别语言"
                  className="inline-flex items-center rounded-lg border border-border/70 bg-muted/40 p-0.5"
                >
                  {LANGUAGE_OPTIONS.map((option, index) => {
                    const selected = prefs.language === option.value;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        tabIndex={selected ? 0 : -1}
                        onClick={() => updateVoicePrefs({ language: option.value })}
                        onKeyDown={(event) =>
                          handleRovingKeyDown(event, index, LANGUAGE_OPTIONS.length, (nextIndex) => {
                            const next = LANGUAGE_OPTIONS[nextIndex];
                            if (next) updateVoicePrefs({ language: next.value });
                          })
                        }
                        className={cn(
                          "rounded-md px-3.5 py-1 text-xs font-medium transition-colors",
                          selected
                            ? "bg-background text-foreground shadow-xs"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {option.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </SettingsSearchTarget>

            <SettingsSearchTarget id="voice-microphone">
              <div className="space-y-2.5 px-4 py-3.5">
                <div className="space-y-0.5">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium text-foreground">麦克风</span>
                    {micPermission === "granted" ? (
                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                        <CheckIcon className="size-3" />
                        已授权
                      </span>
                    ) : micPermission === "denied" ? (
                      <button
                        type="button"
                        onClick={() => void handleRequestMicAccess()}
                        className="inline-flex items-center gap-1 rounded-full bg-destructive/15 px-2 py-0.5 text-[11px] font-medium text-destructive hover:bg-destructive/20"
                      >
                        未授权 · 前往系统设置
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void handleRequestMicAccess()}
                        className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground hover:text-foreground"
                      >
                        点击授权
                      </button>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    自动使用系统默认输入；外接麦克风或耳机可指定设备。
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      releaseWarmMicrophone();
                      updateVoicePrefs({ inputDeviceId: "" });
                    }}
                    className={cn(
                      "rounded-full border px-3 py-1 text-xs font-medium transition-colors",
                      prefs.inputDeviceId === ""
                        ? "border-foreground bg-foreground text-background"
                        : "border-border/70 bg-background text-foreground hover:bg-muted/60",
                    )}
                  >
                    自动（系统默认）
                  </button>
                  {microphones.map((device, index) => {
                    const selected = prefs.inputDeviceId === device.deviceId;
                    const label = device.label.trim() || `麦克风 ${index + 1}`;
                    return (
                      <button
                        key={device.deviceId}
                        type="button"
                        onClick={() => {
                          releaseWarmMicrophone();
                          updateVoicePrefs({ inputDeviceId: device.deviceId });
                        }}
                        className={cn(
                          "max-w-56 truncate rounded-full border px-3 py-1 text-xs font-medium transition-colors",
                          selected
                            ? "border-foreground bg-foreground text-background"
                            : "border-border/70 bg-background text-foreground hover:bg-muted/60",
                        )}
                      >
                        {label}
                      </button>
                    );
                  })}
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label="刷新麦克风列表"
                    disabled={loadingMics}
                    onClick={() => void refreshMicrophones()}
                  >
                    <RefreshCwIcon className={cn("size-3.5", loadingMics && "motion-safe:animate-spin")} />
                  </Button>
                </div>
              </div>
            </SettingsSearchTarget>

            <SettingsSearchTarget id="dictation-shortcut-mode">
              <div className="space-y-2.5 px-4 py-3.5">
                <div className="space-y-0.5">
                  <div className="text-sm font-medium text-foreground">快捷键</div>
                  <p className="text-xs text-muted-foreground">在输入框中一键开始或停止语音输入。</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setCapturingShortcut((prev) => !prev)}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors",
                      capturingShortcut
                        ? "border-primary bg-primary/10 text-primary"
                        : prefs.shortcut === "custom"
                          ? "border-foreground bg-foreground text-background"
                          : "border-border/70 bg-background text-foreground hover:bg-muted/60",
                    )}
                  >
                    <KeyboardIcon className="size-3.5" />
                    <span>{capturingShortcut ? "按下组合键（Esc 取消）…" : shortcutDisplay}</span>
                  </button>
                  {SHORTCUT_PRESETS.map((preset) => {
                    const selected = !capturingShortcut && prefs.shortcut === preset;
                    return (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => {
                          setCapturingShortcut(false);
                          updateVoicePrefs({ shortcut: preset });
                        }}
                        className={cn(
                          "rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors",
                          selected
                            ? "border-foreground bg-foreground text-background"
                            : "border-border/70 bg-background text-foreground hover:bg-muted/60",
                        )}
                      >
                        {shortcutPresetLabel(preset, platform, prefs.customShortcut)}
                      </button>
                    );
                  })}
                </div>
              </div>
            </SettingsSearchTarget>

            <div className="space-y-2.5 px-4 py-3.5">
              <div className="space-y-0.5">
                <div className="text-sm font-medium text-foreground">触发方式</div>
                <p className="text-xs text-muted-foreground">{currentTriggerInfo.description}</p>
              </div>
              <div
                role="radiogroup"
                aria-label="语音输入触发方式"
                className="inline-flex flex-wrap items-center rounded-lg border border-border/70 bg-muted/40 p-0.5"
              >
                {TRIGGER_MODES.map((mode, index) => {
                  const selected = prefs.triggerMode === mode.value;
                  return (
                    <button
                      key={mode.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      tabIndex={selected ? 0 : -1}
                      onClick={() => updateVoicePrefs({ triggerMode: mode.value })}
                      onKeyDown={(event) =>
                        handleRovingKeyDown(event, index, TRIGGER_MODES.length, (nextIndex) => {
                          const next = TRIGGER_MODES[nextIndex];
                          if (next) updateVoicePrefs({ triggerMode: next.value });
                        })
                      }
                      className={cn(
                        "rounded-md px-3 py-1 text-xs font-medium transition-colors",
                        selected
                          ? "bg-background text-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {mode.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </SettingsGroup>
        </div>

        <SettingsSearchTarget id="speech-post-processing">
          <SectionHeading title="润色" />
          <SettingsGroup>
            <div className="flex items-center justify-between gap-4 px-4 py-3.5">
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium text-foreground">官方语音润色</span>
                  <span className="rounded-full bg-sky-500/15 px-2 py-0.5 text-[11px] font-medium text-sky-700 dark:text-sky-300">
                    官方润色 · DeepSeek Flash
                  </span>
                </div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  开启后在识别完成后整理标点、祛除口癖并校准专有词与工程需求结构；关闭或离线时直接使用端侧原文。
                </p>
              </div>
              <Switch
                aria-label="官方语音润色"
                checked={prefs.polishEnabled}
                onCheckedChange={(checked) => updateVoicePrefs({ polishEnabled: checked })}
              />
            </div>

            <div className="flex items-center justify-between gap-4 px-4 py-3.5">
              <div className="min-w-0 space-y-0.5">
                <div className="text-sm font-medium text-foreground">润色规则</div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  官方默认主打研发与技术场景的工程需求整理润色，可按习惯调整；只做润色，绝不回答或扩写。
                </p>
              </div>
              <Button
                size="sm"
                variant="outline"
                onClick={() => openRulesDialog()}
              >
                编辑
              </Button>
            </div>

            <SettingsSearchTarget id="speech-dictionary">
              <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                <div className="min-w-0 space-y-0.5">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium text-foreground">自定义词典</span>
                    {dictionaryCount > 0 ? (
                      <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground tabular-nums">
                        {dictionaryCount} 词
                      </span>
                    ) : null}
                  </div>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    写入常用人名、产品名、技术术语或容易识别错的词，端侧识别与润色时会优先参考。
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => openDictDialog()}
                >
                  编辑
                </Button>
              </div>
            </SettingsSearchTarget>
          </SettingsGroup>
        </SettingsSearchTarget>

        <SettingsSearchTarget id="voice-preferences">
          <SectionHeading title="偏好" />
          <SettingsGroup>
            <div className="flex items-center justify-between gap-4 px-4 py-3.5">
              <div className="min-w-0 space-y-0.5">
                <div className="text-sm font-medium text-foreground">语音输入时静音</div>
                <p className="text-xs text-muted-foreground">
                  语音输入时临时静音应用内声音输出，结束后自动恢复。
                </p>
              </div>
              <Switch
                aria-label="语音输入时静音"
                checked={prefs.muteWhileRecording}
                onCheckedChange={(checked) => updateVoicePrefs({ muteWhileRecording: checked })}
              />
            </div>

            <div className="flex items-center justify-between gap-4 px-4 py-3.5">
              <div className="min-w-0 space-y-0.5">
                <div className="text-sm font-medium text-foreground">快速启动语音输入</div>
                <p className="text-xs text-muted-foreground">
                  用完后让麦克风短暂待命，缩短下次按键启动等待；30 分钟无使用自动释放。
                </p>
              </div>
              <Switch
                aria-label="快速启动语音输入"
                checked={prefs.quickStart}
                onCheckedChange={(checked) => {
                  if (!checked) releaseWarmMicrophone();
                  updateVoicePrefs({ quickStart: checked });
                }}
              />
            </div>

            <div className="flex items-center justify-between gap-4 px-4 py-3.5">
              <div className="min-w-0 space-y-0.5">
                <div className="text-sm font-medium text-foreground">交互提示音</div>
                <p className="text-xs text-muted-foreground">
                  语音输入开始和结束时播放清脆的触感短提示音。
                </p>
              </div>
              <Switch
                aria-label="交互提示音"
                checked={prefs.soundCues}
                onCheckedChange={(checked) => {
                  updateVoicePrefs({ soundCues: checked });
                  if (checked) void playVoiceSoundCue("start", true);
                }}
              />
            </div>
          </SettingsGroup>
        </SettingsSearchTarget>

        <SettingsSearchTarget id="voice-usage">
          <SectionHeading
            title="用量"
            action={
              <Button
                size="xs"
                variant="outline"
                disabled={
                  usage.count === 0 &&
                  usage.noSpeech === 0 &&
                  usage.failed === 0 &&
                  usage.history.length === 0
                }
                className="text-destructive hover:text-destructive"
                onClick={() => {
                  resetVoiceUsage();
                  setHistoryOpen(false);
                }}
              >
                重置统计
              </Button>
            }
          />
          <SettingsGroup>
            <div className="grid grid-cols-3 gap-4 px-4 py-4">
              <div className="space-y-1">
                <div className="text-xs text-muted-foreground">时长</div>
                <div className="text-xl font-semibold tabular-nums text-foreground">
                  {formatVoiceUsageDuration(usage.totalTenths)}
                </div>
              </div>
              <div className="space-y-1">
                <div className="text-xs text-muted-foreground">识别次数</div>
                <div className="text-xl font-semibold tabular-nums text-foreground">
                  {usage.count}
                </div>
                <div className="text-[11px] text-muted-foreground tabular-nums">
                  无语音 {usage.noSpeech} · 失败 {usage.failed}
                </div>
              </div>
              <div className="space-y-1">
                <div className="text-xs text-muted-foreground">已润色</div>
                <div className="text-xl font-semibold tabular-nums text-foreground">
                  {usage.polishedCount}
                </div>
              </div>
            </div>

            <div>
              <button
                type="button"
                aria-expanded={historyOpen}
                onClick={() => setHistoryOpen((prev) => !prev)}
                className="flex w-full items-center justify-between px-4 py-3 text-left text-xs font-medium text-foreground hover:bg-muted/40"
              >
                <span>最近识别（{usage.history.length}）</span>
                {historyOpen ? (
                  <ChevronDownIcon className="size-4 text-muted-foreground" />
                ) : (
                  <ChevronRightIcon className="size-4 text-muted-foreground" />
                )}
              </button>
              {historyOpen ? (
                <div className="border-t border-border/50 px-4 py-3">
                  {usage.history.length === 0 ? (
                    <p className="text-xs text-muted-foreground">暂无语音识别记录。</p>
                  ) : (
                    <div className="space-y-2.5">
                      {usage.history.map((item) => {
                        const finalText = item.polishedText ?? item.rawText;
                        return (
                          <div
                            key={item.id}
                            className="rounded-lg border border-border/60 bg-background/70 p-2.5 text-xs"
                          >
                            <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                              <div className="flex items-center gap-2 tabular-nums">
                                <span>{formatHistoryTime(item.timestampMs)}</span>
                                <span>{(item.durationTenths / 10).toFixed(1)}s</span>
                                <span className="rounded bg-muted px-1.5 py-0.5 text-[10px]">
                                  {item.tierLabel}
                                </span>
                                {item.polishedText ? (
                                  <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] text-sky-700 dark:text-sky-300">
                                    已润色
                                  </span>
                                ) : null}
                              </div>
                              <button
                                type="button"
                                aria-label="复制文本"
                                className="text-muted-foreground hover:text-foreground"
                                onClick={() => {
                                  void navigator.clipboard?.writeText(finalText);
                                  toastManager.add({ type: "success", title: "已复制到剪贴板" });
                                }}
                              >
                                <CopyIcon className="size-3.5" />
                              </button>
                            </div>
                            <p className="whitespace-pre-wrap text-foreground">{finalText}</p>
                            {item.polishedText && item.polishedText !== item.rawText ? (
                              <p className="mt-1 whitespace-pre-wrap text-[11px] text-muted-foreground">
                                原文：{item.rawText}
                              </p>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : null}
            </div>
          </SettingsGroup>
        </SettingsSearchTarget>
      </div>

      <Dialog
        open={rulesDialogOpen}
        onOpenChange={(open) => {
          if (open) {
            setRulesDialogOpen(true);
            return;
          }
          requestCloseRulesDialog();
        }}
      >
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>编辑润色规则</DialogTitle>
          </DialogHeader>
          {rulesDiscardArmed ? (
            <div
              role="alert"
              className="mx-6 mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
            >
              <span className="font-medium">有未保存的修改，关闭后将丢失。</span>
              <span className="flex items-center gap-2">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => setRulesDiscardArmed(false)}
                >
                  继续编辑
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="destructive"
                  onClick={() => forceCloseRulesDialog()}
                >
                  放弃修改
                </Button>
              </span>
            </div>
          ) : null}
          <DialogPanel>
            <Textarea
              rows={10}
              value={rulesDraft}
              onChange={(event) => setRulesDraft(event.target.value)}
              placeholder="输入语音润色规则…"
            />
          </DialogPanel>
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => setRulesDraft(DEFAULT_SPEECH_POST_PROCESSING_PROMPT)}
            >
              恢复默认
            </Button>
            <Button variant="outline" onClick={() => requestCloseRulesDialog()}>
              取消
            </Button>
            <Button
              onClick={() => {
                const trimmed = rulesDraft.trim();
                updateVoicePrefs({
                  polishRules: trimmed === DEFAULT_SPEECH_POST_PROCESSING_PROMPT.trim() ? "" : trimmed,
                });
                forceCloseRulesDialog();
              }}
            >
              保存
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <Dialog
        open={dictDialogOpen}
        onOpenChange={(open) => {
          if (open) {
            setDictDialogOpen(true);
            return;
          }
          requestCloseDictDialog();
        }}
      >
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>编辑自定义词典</DialogTitle>
          </DialogHeader>
          {dictDiscardArmed ? (
            <div
              role="alert"
              className="mx-6 mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
            >
              <span className="font-medium">有未保存的修改，关闭后将丢失。</span>
              <span className="flex items-center gap-2">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => setDictDiscardArmed(false)}
                >
                  继续编辑
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="destructive"
                  onClick={() => forceCloseDictDialog()}
                >
                  放弃修改
                </Button>
              </span>
            </div>
          ) : null}
          <DialogPanel>
            <p className="text-xs text-muted-foreground">
              每行或用逗号分隔输入专有词、人名或项目术语；如需映射常见误读，可写为「正确写法 = 误读1, 误读2」。
            </p>
            <Textarea
              rows={8}
              value={dictDraft}
              onChange={(event) => setDictDraft(event.target.value)}
              placeholder={"CrommaCode, MyGo, Qwen3-ASR\nSilero = 希勒罗"}
            />
          </DialogPanel>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setDictDraft("")}>
              清空
            </Button>
            <Button variant="outline" onClick={() => requestCloseDictDialog()}>
              取消
            </Button>
            <Button
              onClick={() => {
                updateVoicePrefs({ dictionaryText: dictDraft.trim() });
                forceCloseDictDialog();
              }}
            >
              保存
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <Dialog open={linkDialogOpen} onOpenChange={setLinkDialogOpen}>
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>导入本地 GGUF 模型</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <p className="text-xs text-muted-foreground">
              选择已下载的 GGUF 模型文件或目录，系统会校验 SHA-256 并以链接方式导入，不重复占用磁盘空间。
            </p>
            <div className="flex gap-2">
              <Input
                value={linkPath}
                onChange={(event) => setLinkPath(event.target.value)}
                placeholder="输入 GGUF 文件或文件夹路径"
              />
              {window.desktopBridge?.pickFolder ? (
                <Button variant="outline" onClick={() => void handleBrowseLocalFolder()}>
                  浏览
                </Button>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" onClick={() => setLinkDialogOpen(false)}>
              取消
            </Button>
            <Button
              disabled={linking || !linkPath.trim()}
              onClick={() => void handleLinkLocalModels()}
            >
              {linking ? "校验中…" : "导入"}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </SettingsPageContainer>
  );
}
