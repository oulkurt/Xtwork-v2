# Model channel provider icons

## Overview

The model channels settings page renders official brand icons across all provider and subscription entry points in [XtworkModelChannelsSettings.tsx](../overlay/files/apps/web/src/components/settings/XtworkModelChannelsSettings.tsx).

## Architecture

- Brand registry and SVG components live in [XtworkModelProviderIcon.tsx](../overlay/files/apps/web/src/components/settings/XtworkModelProviderIcon.tsx).
- `MODEL_PROVIDER_BRAND_BY_TYPE` maps all 23 provider types defined in [providerCatalog.ts](../runtime/providerCatalog.ts) to 14 brand keys (`company-team`, `anthropic`, `openai`, `github-copilot`, `xai`, `deepseek`, `google`, `kimi`, `zhipu`, `volcengine`, `minimax`, `qwen`, `xiaomi`, `custom`).
- `resolveModelProviderBrand` uses own-property lookup and falls back to `custom` for unregistered types.
- `ModelProviderIcon` renders each brand SVG with `aria-hidden="true"`, `data-provider-icon`, no inline `<title>`, and explicit `opacity-100` (plus `text-current` on monochrome marks) so contrast holds across light/dark surfaces, select triggers, dropdown items, outline buttons, and primary buttons.

## UI touchpoints

- Add/Edit channel modal: replaced the native `<select>` for `供应商类型` with Base UI `Select` (`SelectTrigger`, `SelectValue`, `SelectPopup`, `SelectItem`) so both the trigger and all 21 selectable options display their brand icon.
- Personal channels toolbar: replaced the generic lightning icon on the `ChatGPT Codex 订阅`, `GitHub Copilot 订阅`, and `xAI Grok 订阅` buttons with `ModelProviderIcon`.
- OAuth subscription login dialog: replaced the generic CPU and lightning icons in the dialog title and start button with `ModelProviderIcon`.
- Member channel cards: prefixed each channel name with its matching `ModelProviderIcon`.

## Icon sources

- Anthropic and OpenAI marks reuse upstream `AnthropicIcon` and `OpenAI` from `apps/web/src/components/Icons.tsx`.
- GitHub Copilot, xAI Grok, DeepSeek, Google, Kimi, Zhipu, Volcengine, MiniMax, and Qwen marks use official vector paths from LobeHub Icons (MIT).
- Xiaomi uses the official squircle mark from Simple Icons (CC0) with an interior white backing rect for dark-theme legibility.
- Company team and custom endpoint entries use `Building2Icon` and `ServerIcon` from `lucide-react`.

## Verification

Browser behavior coverage lives in [XtworkModelChannelsSettings.browser.test.tsx](../overlay/files/apps/web/src/components/settings/XtworkModelChannelsSettings.browser.test.tsx).
