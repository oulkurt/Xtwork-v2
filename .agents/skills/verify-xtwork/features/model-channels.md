# Model channels and zero-channel banner

Model channels verifies that a clean launch with no configured channels shows the zero-channel warning banner on home, navigates from that banner to `/settings/channels`, and serves redacted channel state without leaking credentials.

## Sub-features

- `zero-channel-banner` shows `欢迎使用小瞳，请先配置模型渠道` on home when no channel or fallback model is configured.
- `zero-channel-navigate` opens `/settings/channels` when clicking `前往配置模型渠道`.
- `channels-state-readback` confirms `GET /api/xtwork/channels/state` returns valid redacted channel state.

## How to get to it (user POV)

- Launch 小瞳 Work v2 with no configured model channels and open `/#/`.
- Click `前往配置模型渠道` inside the home warning banner.
- Open Settings and choose `模型渠道` (`/settings/channels`) directly to view `公司团队渠道` and member channel sections.

## Driving it with control-xtwork.mjs

Preconditions:

- Isolated session launched in zero-channel mode: `.agents/skills/verify-xtwork/scripts/control-xtwork.mjs launch --run-id <run-id> --zero-channel`.
- `doctor` reports `"healthy": true` and `"buildFresh": true`.
- Set `CTL=.agents/skills/verify-xtwork/scripts/control-xtwork.mjs` and `SESSION=/tmp/xtwork-verify-<run-id>/session.json`.

- **Observe zero-channel banner on home.** Open `/` and wait for the banner. Run `"$CTL" browser --session "$SESSION" goto /`, `"$CTL" browser --session "$SESSION" wait --selector '[data-testid="xtwork-zero-channel-banner"]'`, and `"$CTL" browser --session "$SESSION" wait --text "欢迎使用小瞳，请先配置模型渠道" --exact`. Capture proof with `"$CTL" browser --session "$SESSION" screenshot --out model-channels/01-zero-channel-banner.png` and `"$CTL" browser --session "$SESSION" snapshot --out model-channels/01-zero-channel-banner.aria.txt`.
- **Navigate via banner CTA.** Click `前往配置模型渠道`. Run `"$CTL" browser --session "$SESSION" click --role button --name "前往配置模型渠道" --exact`, `"$CTL" browser --session "$SESSION" wait --url '#/settings/channels'`, and `"$CTL" browser --session "$SESSION" wait --text "公司团队渠道" --exact --nth first`. The Model Channels settings page loads.
- **Capture channels page and API proof.** Run `"$CTL" browser --session "$SESSION" screenshot --out model-channels/02-channels-page.png`, `"$CTL" browser --session "$SESSION" snapshot --out model-channels/02-channels-page.aria.txt`, `"$CTL" browser --session "$SESSION" errors --out model-channels/console-errors.json`, and `"$CTL" api --session "$SESSION" GET /api/xtwork/channels/state --out model-channels/api-readback.json`. Readback contains a `channels` array with `"zeroChannelState": true` and no plaintext API keys or tokens.

## Gotchas

- Running `launch` without `--zero-channel` configures a loopback mock model upstream, which hides the zero-channel banner. Always pass `--zero-channel` for this feature.
- Known defect on `main@2c35238`: in `--zero-channel` mode, when no default model selection exists, uninstalled coding agents appearing earlier in the provider list can win initial composer selection ahead of `小瞳 Agent`, preventing `[data-testid="xtwork-zero-channel-banner"]` from rendering on `/#/`. If step 1 times out, report that failure and do not substitute a direct `goto /settings/channels` as a passing banner check.
