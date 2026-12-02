# Sidebar plugin panels

Sidebar plugin panels verifies that enabled plugins appear in the left sidebar, open sandboxed panels, persist newly created todo items across reload, and open from the `打开面板` button in Settings.

## Sub-features

- `sidebar-open-todo` opens the `待办` panel from the left sidebar button.
- `todo-create-persist` creates a todo item inside the panel and reads it back after reloading the app.
- `settings-open-panel` opens a plugin panel directly from the `打开面板` button in `/settings/plugins`.

## How to get to it (user POV)

- Click the `待办` button in the left sidebar utility bar.
- Type a todo title into `待办内容` and press `Enter`.
- Click `关闭` in the panel header to dismiss the modal.
- Open `/settings/plugins` and click `打开面板` on an enabled plugin.

## Driving it with control-xtwork.mjs

Preconditions:

- Isolated session launched with `.agents/skills/verify-xtwork/scripts/control-xtwork.mjs launch --run-id <run-id>`.
- `doctor` reports `"healthy": true` and `"buildFresh": true`.
- Set `CTL=.agents/skills/verify-xtwork/scripts/control-xtwork.mjs` and `SESSION=/tmp/xtwork-verify-<run-id>/session.json`.

- **Open Todo panel from sidebar.** Navigate to `/` and click `待办`. Run `"$CTL" browser --session "$SESSION" goto /`, `"$CTL" browser --session "$SESSION" wait --selector '[data-chat-composer-form]'`, `"$CTL" browser --session "$SESSION" click --role button --name "待办" --exact`, and `"$CTL" browser --session "$SESSION" wait --selector 'iframe[title="待办"]'`. The `待办` panel modal becomes visible.
- **Create a todo item.** Enter text inside the panel and submit. Run `"$CTL" browser --session "$SESSION" fill --frame "待办" --role textbox --name "待办内容" --value "Verification todo item"`, `"$CTL" browser --session "$SESSION" press --frame "待办" --role textbox --name "待办内容" --key Enter`, and `"$CTL" browser --session "$SESSION" wait --frame "待办" --text "Verification todo item" --exact`. The new item appears inside the `待办` panel.
- **Capture created proof.** Run `"$CTL" browser --session "$SESSION" screenshot --out sidebar-plugin-panels/01-todo-created.png` and `"$CTL" browser --session "$SESSION" snapshot --frame "待办" --out sidebar-plugin-panels/01-todo-created.aria.txt`. Both show `Verification todo item`.
- **Close, reload, and confirm persistence.** Dismiss the panel via its header button, reload, and reopen `待办`. Run `"$CTL" browser --session "$SESSION" click --role button --name-regex '^(关闭|Close)$'`, `"$CTL" browser --session "$SESSION" wait --selector 'iframe[title="待办"]' --state hidden`, `"$CTL" browser --session "$SESSION" reload`, `"$CTL" browser --session "$SESSION" wait --selector '[data-chat-composer-form]'`, `"$CTL" browser --session "$SESSION" click --role button --name "待办" --exact`, and `"$CTL" browser --session "$SESSION" wait --frame "待办" --text "Verification todo item" --exact`. Capture proof with `"$CTL" browser --session "$SESSION" screenshot --out sidebar-plugin-panels/02-todo-reopened.png` and `"$CTL" browser --session "$SESSION" snapshot --frame "待办" --out sidebar-plugin-panels/02-todo-reopened.aria.txt`.
- **Open panel from Settings.** Close `待办`, go to `/settings/plugins`, and click `打开面板`. Run `"$CTL" browser --session "$SESSION" click --role button --name-regex '^(关闭|Close)$'`, `"$CTL" browser --session "$SESSION" wait --selector 'iframe[title="待办"]' --state hidden`, `"$CTL" browser --session "$SESSION" goto /settings/plugins`, `"$CTL" browser --session "$SESSION" click --role button --name "打开面板" --exact --nth first`, and `"$CTL" browser --session "$SESSION" wait --selector 'iframe[title="待办"], iframe[title="日程"]' --nth first`.
- **Capture Settings-entry proof.** Run `"$CTL" browser --session "$SESSION" screenshot --out sidebar-plugin-panels/03-opened-from-settings.png`, `"$CTL" browser --session "$SESSION" snapshot --out sidebar-plugin-panels/03-opened-from-settings.aria.txt`, and `"$CTL" browser --session "$SESSION" errors --out sidebar-plugin-panels/console-errors.json`. Error count is `0`.

## Gotchas

- Plugin panels render inside sandboxed iframes; always pass `--frame "待办"` (or `"日程"`, `"Obsidian 笔记"`) for actions and snapshots inside the panel.
- When focus is inside the iframe, pressing `Escape` is captured by the iframe instead of closing the modal. Click the modal header button `关闭` (`Close` in English mode).
- Wait for the panel iframe to reach `--state hidden` after closing before reloading or navigating away.
