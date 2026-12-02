# Ordinary home and Navigator

Ordinary home verifies that 小瞳 Work v2 launches in simplified Chinese, displays the Navigator and Threads sidebar sections without developer clutter or leaked upstream branding, and opens the Navigator Manage drawer.

## Sub-features

- `home-zh-default` renders the default simplified Chinese draft screen with composer, `领航员`, `对话`, and `文件夹`.
- `home-brand-hygiene` excludes `T3 Code` and `Unknown Subject` from visible text.
- `navigator-slot-open` opens the default Navigator view from the sidebar slot.
- `navigator-manage-drawer` opens the Navigator `管理` configuration panel.

## How to get to it (user POV)

- Open the desktop app root route (`/#/`).
- Click the default Navigator entry in the left sidebar under `领航员`.
- Click the `管理` button in the Navigator top bar.

## Driving it with control-xtwork.mjs

Preconditions:

- Isolated session launched with `.agents/skills/verify-xtwork/scripts/control-xtwork.mjs launch --run-id <run-id>`.
- `doctor` reports `"healthy": true` and `"buildFresh": true`.
- Set `CTL=.agents/skills/verify-xtwork/scripts/control-xtwork.mjs` and `SESSION=/tmp/xtwork-verify-<run-id>/session.json`.

- **Open home.** Navigate to root and wait for the composer and Navigator slot. Run `"$CTL" browser --session "$SESSION" goto /`, `"$CTL" browser --session "$SESSION" wait --selector '[data-chat-composer-form]'`, and `"$CTL" browser --session "$SESSION" wait --selector '[data-testid="leader-sidebar-slot"]'`. Both controls become visible and the URL hash moves to a draft route.
- **Check copy and branding.** Read visible page text. Run `"$CTL" browser --session "$SESSION" text`. Output contains `领航员`, `对话`, and `文件夹`, and contains neither `T3 Code` nor `Unknown Subject`.
- **Capture home proof.** Save initial visual and ARIA evidence. Run `"$CTL" browser --session "$SESSION" screenshot --out ordinary-home/01-home-zh.png` and `"$CTL" browser --session "$SESSION" snapshot --out ordinary-home/01-home-zh.aria.txt`. Both files exist and show the Chinese home screen.
- **Open default Navigator.** Click the default Navigator item in the sidebar. Run `"$CTL" browser --session "$SESSION" click --selector '[data-testid="leader-slot-leader-default"]'` and `"$CTL" browser --session "$SESSION" wait --selector '[data-testid="leader-supervisory-bar"]'`. The Navigator header and supervisory bar become visible.
- **Open Manage drawer.** Click `管理` and confirm the config panel appears. Run `"$CTL" browser --session "$SESSION" click --role button --name "管理" --exact` and `"$CTL" browser --session "$SESSION" wait --selector '[data-testid="leader-config-panel"]'`. The Navigator configuration drawer opens cleanly.
- **Capture Navigator proof.** Save post-action screenshot, ARIA snapshot, and runtime errors. Run `"$CTL" browser --session "$SESSION" screenshot --out ordinary-home/02-navigator-drawer.png`, `"$CTL" browser --session "$SESSION" snapshot --out ordinary-home/02-navigator-drawer.aria.txt`, and `"$CTL" browser --session "$SESSION" errors --out ordinary-home/console-errors.json`. Error count is `0`.

## Gotchas

- Ordinary mode hides developer-only controls (`Pull requests`, `Issues`, terminal, model picker). Do not assert their presence on the default home screen.
- Opening `/` redirects to a `/#/draft/...` URL; wait on `[data-chat-composer-form]` rather than an exact `/#/` hash.
