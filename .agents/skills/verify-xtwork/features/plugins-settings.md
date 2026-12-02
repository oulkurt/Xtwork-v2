# Plugins settings

Plugins settings verifies that `/settings/plugins` lists the built-in plugins (`待办`, `日程`, `Obsidian 笔记`), binds a local Obsidian folder, grants capabilities, toggles a functional plugin cleanly without getting stuck busy, and persists state across reload and backend API readback.

## Sub-features

- `plugins-list` displays `待办`, `日程`, and `Obsidian 笔记` with status badges.
- `obsidian-folder-bind` binds the seeded Obsidian vault via `选择文件夹` and enables `Obsidian 笔记` (confirming capability consent if prompted).
- `functional-toggle-reset` turns `启用 日程` off and back on without leaving the switch disabled or showing an error alert.
- `plugins-persist` retains bound and enabled state after reload and matches `GET /api/xtwork/plugins`.

## How to get to it (user POV)

- Open Settings from the bottom-left sidebar and choose `插件` (`/settings/plugins`).
- Click `选择文件夹` under `Obsidian 笔记`, then turn on `启用 Obsidian 笔记` and click `确认并授予` if the consent dialog appears.
- Toggle `启用 日程` off and then back on.

## Driving it with control-xtwork.mjs

Preconditions:

- Isolated session launched with `.agents/skills/verify-xtwork/scripts/control-xtwork.mjs launch --run-id <run-id>`, seeded `obsidian-vault/Welcome.md` present.
- `doctor` reports `"healthy": true` and `"buildFresh": true`.
- Set `CTL=.agents/skills/verify-xtwork/scripts/control-xtwork.mjs` and `SESSION=/tmp/xtwork-verify-<run-id>/session.json`.

- **Open Plugins settings.** Point the folder picker to the seeded Obsidian vault and open `/settings/plugins`. Run `"$CTL" browser --session "$SESSION" set-picker --target vault`, `"$CTL" browser --session "$SESSION" goto /settings/plugins`, and wait on `"$CTL" browser --session "$SESSION" wait --text "Obsidian 笔记" --exact --nth first`. `待办`, `日程`, and `Obsidian 笔记` are all visible.
- **Capture initial state.** Run `"$CTL" browser --session "$SESSION" screenshot --out plugins-settings/01-initial.png` and `"$CTL" browser --session "$SESSION" snapshot --out plugins-settings/01-initial.aria.txt`. `Obsidian 笔记` initially shows `选择文件夹`.
- **Bind Obsidian vault and enable.** Click `选择文件夹` and wait for `更换文件夹`, then enable `Obsidian 笔记`. Run `"$CTL" browser --session "$SESSION" click --role button --name "选择文件夹" --exact`, `"$CTL" browser --session "$SESSION" wait --role button --name "更换文件夹" --exact`, and `"$CTL" browser --session "$SESSION" click --role switch --name "启用 Obsidian 笔记" --exact`. If a `确认并授予` button appears, run `"$CTL" browser --session "$SESSION" click --role button --name "确认并授予" --exact`. Confirm `"$CTL" browser --session "$SESSION" wait --role switch --name "启用 Obsidian 笔记" --exact --attr aria-checked --attr-value true --enabled` succeeds.
- **Toggle Calendar off and back on.** Run `"$CTL" browser --session "$SESSION" click --role switch --name "启用 日程" --exact` and `"$CTL" browser --session "$SESSION" wait --role switch --name "启用 日程" --exact --attr aria-checked --attr-value false --enabled`, then `"$CTL" browser --session "$SESSION" click --role switch --name "启用 日程" --exact` and `"$CTL" browser --session "$SESSION" wait --role switch --name "启用 日程" --exact --attr aria-checked --attr-value true --enabled`. Confirm error alert count is `0` with `"$CTL" browser --session "$SESSION" count --selector '[role="alert"]:not(:has-text("云端模型出站隐私说明"))'`.
- **Capture post-action state.** Run `"$CTL" browser --session "$SESSION" screenshot --out plugins-settings/02-after-actions.png` and `"$CTL" browser --session "$SESSION" snapshot --out plugins-settings/02-after-actions.aria.txt`. All three built-in plugins show `已启用`.
- **Confirm persistence across reload and API.** Reload the page and read back backend state. Run `"$CTL" browser --session "$SESSION" reload`, `"$CTL" browser --session "$SESSION" wait --role button --name "更换文件夹" --exact`, `"$CTL" browser --session "$SESSION" screenshot --out plugins-settings/03-after-reload.png`, `"$CTL" browser --session "$SESSION" snapshot --out plugins-settings/03-after-reload.aria.txt`, `"$CTL" browser --session "$SESSION" errors --out plugins-settings/console-errors.json`, and `"$CTL" api --session "$SESSION" GET /api/xtwork/plugins --out plugins-settings/api-readback.json`. Readback shows `obsidian.folderPath` set to the session vault path, `obsidian.enabled: true`, `calendar.enabled: true`, and `0` runtime errors.

## Gotchas

- Always run `set-picker --target vault` before clicking `选择文件夹`; otherwise the default picker points to `test-folder`.
- If Obsidian was already bound earlier in the same session, the button label is `更换文件夹` instead of `选择文件夹`.
- The static `云端模型出站隐私说明` notice under `Obsidian 笔记` uses `role="alert"`; exclude it when checking for runtime error alerts.
