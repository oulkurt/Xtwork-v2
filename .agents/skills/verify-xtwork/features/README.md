# 小瞳 Work v2 verification map

This directory is the maintained source for verifying the user-facing behavior of 小瞳 Work v2. Read this index before driving the app, then follow the matching feature file as the recipe.

## Baseline preconditions

- Build the packaged app at the target checkout with `node scripts/build-server.mjs && node scripts/build-desktop.mjs --skip-dmg`.
- Launch an isolated session with `.agents/skills/verify-xtwork/scripts/control-xtwork.mjs launch --run-id <run-id>` (add `--zero-channel` only when a recipe specifies it).
- Run `.agents/skills/verify-xtwork/scripts/control-xtwork.mjs doctor --session /tmp/xtwork-verify-<run-id>/session.json` and require `"healthy": true` and `"buildFresh": true`.
- Never drive an instance started outside the current verification run or pointing at `~/Library/Application Support/Xtwork-v2`.

## Driving conventions

- Start each recipe from a clean isolated session unless its preconditions say otherwise.
- Prefer ARIA roles, accessible names, and stable `data-testid` handles over DOM positions or coordinates.
- Treat every command as literal and keep quoted Chinese/English names and flags intact.
- Drive UI interactions through `control-xtwork.mjs browser --session <session> ...`.
- Read backend persistence state through `control-xtwork.mjs api --session <session> GET ...`.
- Always finish with `control-xtwork.mjs cleanup --session <session>` and confirm evidence files remain intact under `<repo-root>/.build/verify-evidence/<run-id>/`.

## Proof and skip reporting

- Capture both the user action and the resulting state, not only a final screen.
- UI proof includes a `.png` screenshot, a `.aria.txt` accessibility snapshot with app identity visible, and `console-errors.json`.
- Mutation proof includes a read-only second view after `browser reload` and/or `api GET` readback.
- Record the feature ID and entry point used in the output subdirectory name (for example `plugins-settings/02-after-actions.png`).
- Report any unreachable path with the attempted command and unmet precondition. Do not report a skipped path as verified through another entry point.

## Feature entry contract

Each feature file starts with an H1 title and one summary paragraph describing user-visible behavior, followed by exactly four H2 sections in order:

1. `Sub-features` lists short IDs with one line per behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with control-xtwork.mjs` starts with `Preconditions:` and pairs each user action with exact literal commands and observable results.
4. `Gotchas` lists traps and known defects that can invalidate a verification run.

Keep implementation details out of the map. Name only user paths, stable handles, required state, commands, and observable proof.

## Features

- [Ordinary home and Navigator](./ordinary-home.md) covers default simplified Chinese startup, brand hygiene, Navigator sidebar slot, and the Navigator Manage drawer.
- [Chat and local folder workflow](./chat-local-folder.md) covers attaching the seeded local folder, running a real 小瞳 Agent turn, and inspecting the Diff panel for `evidence.txt`.
- [Plugins settings](./plugins-settings.md) covers `/settings/plugins` built-in listing, Obsidian vault folder binding, capability consent, busy-state recovery on toggle, and reload + API persistence.
- [Sidebar plugin panels](./sidebar-plugin-panels.md) covers opening the sandboxed `待办` iframe panel from the sidebar, creating and persisting a todo across reload, and opening a panel via `打开面板` from Settings.
- [Model channels and zero-channel banner](./model-channels.md) covers the unconfigured zero-channel warning banner on home, navigating to `/settings/channels`, and redacted channel state API readback.
