# Offline voice input

## Overview

Offline voice input replaces the upstream multi-environment, cloud-provider, and 59-model voice subsystem with an in-app 3-tier local dictation pipeline for macOS, Windows, and Linux. Transcription runs on-device via `transcribe-cpp` with Silero VAD v6.2 silence gating and supports `auto`, `zh`, and `en` only.

## Model tiers and mirror downloads

The server catalog lives in [xtworkVoiceCatalog.ts](../overlay/files/apps/server/src/speech/xtworkVoiceCatalog.ts) and is wired into upstream speech services via [053-offline-voice-input.patch](../overlay/patches/053-offline-voice-input.patch).

| Tier | Model ID | GGUF file | Size | Biasing channel |
| --- | --- | --- | --- | --- |
| Small | `xtwork-voice-small` | `whisper-small-Q4_K_M.gguf` | 164 MB | Whisper `family.initialPrompt` only |
| Medium (default) | `xtwork-voice-medium` | `Qwen3-ASR-0.6B-Q4_K_M.gguf` | 562 MB | Qwen3-ASR native `vocabulary` only |
| Large | `xtwork-voice-large` | `Qwen3-ASR-0.6B-Q8_0.gguf` | 811 MB | Qwen3-ASR native `vocabulary` only |

- `SpeechModelStore` downloads from an ordered mirror list (`XTWORK_VOICE_MIRROR_BASE_URL` / `HF_ENDPOINT` override if set, then `https://hf-mirror.com`, then `https://huggingface.co`) with HTTP Range resumption, atomic `.part` staging, and SHA-256 verification.
- Existing Hugging Face cache copies and user-selected local GGUF files are SHA-256 verified and linked without duplicating bytes on disk.
- Silero VAD (`silero-vad-v6.2-F32.gguf`) runs before decoding so silence and keyboard noise resolve cleanly as `no-speech` without invoking ASR or polish.

## Official voice polish

Official polish lives in [xtworkVoicePolish.ts](../overlay/files/apps/server/src/speech/xtworkVoicePolish.ts).

- Enabled by default (`polishEnabled: true`) with an editable 6-rule passthrough prompt and custom dictionary.
- Routes exclusively to the official team channel `xiaotong-work-team/deepseek-flash` through the local bundled model gateway (`bundledPi`).
- When offline, unauthenticated, timed out (9 s), or returning empty/runaway text, it silently returns the raw on-device transcript with custom aliases applied (`polished: false`) and never falls back to a personal custom model.

## Desktop native audio and permissions

Cross-OS shell support lives in [voice.go](../shell/voice.go), [preload.js](../shell/preload.js), and [build-desktop.mjs](../scripts/build-desktop.mjs).

- `SetVoiceAudioMuted` mutes and restores WebView audio output across macOS, Windows, and Linux via `Page.SetAudioMuted`.
- `PlayVoiceEarcon` plays in-memory synthesized 65 ms start and 75 ms stop WAV earcons through `mygo/audio.DecodeSound` with an 80 ms guard window before opening capture.
- `GetMicrophonePermissionStatus`, `RequestMicrophonePermission`, `CheckSystemPermission`, and `OpenSystemSettings` use `mygo/plugins/permissionflow` to inspect and open OS microphone privacy settings on macOS and Windows while treating Linux as ungated.
- `scripts/build-desktop.mjs` sets `macos.infoPlist.NSMicrophoneUsageDescription` in `mygo.json`.

## Frontend controls and settings UI

- Preferences and local usage ledger (duration, count, no-speech, failed, polished count, and last 50 records) live in [xtworkVoicePrefs.ts](../overlay/files/apps/web/src/speech/xtworkVoicePrefs.ts).
- Cross-OS 4-mode shortcut trigger machine (`hybrid`, `push_to_talk`, `double_tap`, `toggle`) with OS-aware presets (`右 ⌘` / `⌥Space` / `⌘⇧M` on macOS; `右 Alt` / `Alt+Shift+Space` / `Ctrl+Shift+M` on Windows and Linux) lives in [xtworkVoiceTrigger.ts](../overlay/files/apps/web/src/speech/xtworkVoiceTrigger.ts).
- Warm-standby capture pooling (idle-gated running `AudioWorklet` without `AudioContext.suspend()`, 30-minute idle auto-release, default off) lives in [xtworkVoiceAudio.ts](../overlay/files/apps/web/src/speech/xtworkVoiceAudio.ts).
- The Settings > Voice panel lives in [XtworkVoiceSettingsPanel.tsx](../overlay/files/apps/web/src/components/settings/XtworkVoiceSettingsPanel.tsx).

## Verification

- Desktop Go tests and 3-OS `go vet`: [voice_test.go](../shell/voice_test.go).
- Server catalog, mirror fallback, biasing isolation, and official polish tests: [xtworkVoice.test.ts](../overlay/files/apps/server/src/speech/xtworkVoice.test.ts).
- Frontend prefs, trigger FSM, and warm-audio tests: [xtworkVoiceFrontend.test.ts](../overlay/files/apps/web/src/speech/xtworkVoiceFrontend.test.ts).
- Browser UI interaction coverage: [XtworkVoiceSettingsPanel.browser.test.tsx](../overlay/files/apps/web/src/components/settings/XtworkVoiceSettingsPanel.browser.test.tsx).
