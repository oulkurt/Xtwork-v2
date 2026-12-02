---
name: verify-xtwork
description: Launch, inspect, drive, and verify 小瞳 Work v2 desktop UI, plugin host, and model-channel surfaces through an isolated real server and persistent Chromium harness. Use when verifying a build, testing user-facing UI/chat/plugin/channel changes, or proving PR readiness.
---

# Verify 小瞳 Work v2

Drive the real packaged `.app` runtime (`node`, server bundle, bundled 小瞳 Agent / `pi`, and `xtwork-plugin-host`) against an isolated loopback port and disposable data directory. Never drive the user's shared data directory under `~/Library/Application Support/Xtwork-v2`.

## Launch

Build the packaged desktop app (requires Node `26.13.1` matching `upstream.lock`) if `.build/desktop-dist/darwin-arm64/小瞳 Work v2.app` does not exist yet or if `doctor` reports `"buildFresh": false` after app code changes:

```sh
node scripts/build-server.mjs
node scripts/build-desktop.mjs --skip-dmg
```

If `scripts/prepare.mjs` reports `Expected a generated T3 worktree at .../.build/t3code` after `.build/upstream` was cleaned, remove `.build/t3code` and re-run `node scripts/build-server.mjs`.

Start an isolated verification instance from a clean data directory with a seeded git folder (`test-folder/evidence.txt`) and seeded Obsidian vault (`obsidian-vault/Welcome.md`):

```sh
.agents/skills/verify-xtwork/scripts/control-xtwork.mjs launch --run-id <run-id>
```

Use `--zero-channel` (no `XTWORK_MODEL_UPSTREAM_*` mock model) when verifying the unconfigured first-run model channel experience:

```sh
.agents/skills/verify-xtwork/scripts/control-xtwork.mjs launch --run-id <run-id> --zero-channel
```

Optional flags: `--repo-root <path>`, `--language <zh-CN|en>`, `--evidence-dir <path>`.

`launch` reserves `/tmp/xtwork-verify-<run-id>` exclusively (`0700`, with `0600` secret files) and rejects reusing an existing `--run-id`. It exits `0` only after `GET /.well-known/t3/environment`, `POST /oauth/token`, `GET /api/xtwork/plugins` (with `todo`, `calendar`, and `obsidian` registered), and `GET /api/xtwork/channels/state` all return `200`, and the server stays alive past a 2.5-second post-startup watchdog check. It writes session metadata to `/tmp/xtwork-verify-<run-id>/session.json` and creates `<evidenceDir>` at `<repo-root>/.build/verify-evidence/<run-id>`. Tear down every launched instance with `cleanup` (see Cleanup below).

## Doctor

Run this read-only health check before driving any flow and whenever any step looks off:

```sh
.agents/skills/verify-xtwork/scripts/control-xtwork.mjs doctor --session /tmp/xtwork-verify-<run-id>/session.json
```

Require `"healthy": true`, `"processAlive": true`, `"headMatches": true`, `"sourceMatches": true`, `"envOk": true`, `"pluginsOk": true`, `"channelsOk": true`, and `"failedPlugins": []`. Check `"buildFresh": true` and `"dirtySources": []` when verifying code edits; if `false`, commit or rebuild `.app` and relaunch before trusting UI results.

## Drive

Read [`features/README.md`](features/README.md) first, then follow the matching feature recipe step by step.

Drive the live app through the persistent Chromium session managed by `control-xtwork.mjs browser` (started lazily on the first `browser` command and bound to the same `--session`):

```sh
SESSION=/tmp/xtwork-verify-<run-id>/session.json
CTL=.agents/skills/verify-xtwork/scripts/control-xtwork.mjs

"$CTL" browser --session "$SESSION" goto /
"$CTL" browser --session "$SESSION" wait --selector '[data-chat-composer-form]'
"$CTL" browser --session "$SESSION" click --role button --name "待办" --exact
"$CTL" browser --session "$SESSION" fill --frame "待办" --role textbox --name "待办内容" --value "Verify item"
"$CTL" browser --session "$SESSION" press --frame "待办" --role textbox --name "待办内容" --key Enter
"$CTL" browser --session "$SESSION" screenshot --out ordinary-home/01-home.png
"$CTL" browser --session "$SESSION" snapshot --out ordinary-home/01-home.aria.txt
"$CTL" browser --session "$SESSION" errors --out ordinary-home/console-errors.json
```

Prefer ARIA roles (`--role`, `--name`, `--exact`), accessible labels, and stable `data-testid` / `data-*` selectors over DOM indices or coordinates. Use `--frame "<iframe title>"` to target sandboxed plugin panels (`待办`, `日程`, `Obsidian 笔记`). Use `set-picker --target <folder|vault>` (or `--path <absPath>`) before clicking a folder picker button so the desktop folder chooser returns the intended seeded directory.

Inspect authenticated backend state directly with `api` (and pass `--out` to persist readback proof under `<evidenceDir>`):

```sh
"$CTL" api --session "$SESSION" GET /api/xtwork/plugins --out plugins-settings/api-readback.json
"$CTL" api --session "$SESSION" GET /api/xtwork/channels/state --out model-channels/api-readback.json
```

## Evidence

- Relative `--out` paths passed to `screenshot`, `snapshot`, `errors`, and `api` are written under `<evidenceDir>` (`<repo-root>/.build/verify-evidence/<run-id>/`).
- Proof standards:
  - Exercise the real user-visible controls, never internal state setters or test-only endpoints.
  - Capture both the action and the resulting state (`screenshot` + ARIA `snapshot` + `errors`), not only a final screen.
  - Verify persistence and side effects after `browser reload` and/or a second read-only `api GET` readback.
  - Inspect captured `.png` screenshots and `.aria.txt` snapshots before reporting a verdict.
  - Mocks are permitted only at the upstream LLM HTTP boundary (`XTWORK_MODEL_UPSTREAM_URL`, disabled under `--zero-channel`).
- Report any unreachable path with the exact attempted command and unmet precondition; never report a skipped entry point as passing.

## Cleanup

Tear down only the exact PIDs (`browserPid`, `serverPid`, `supervisorPid`) recorded in `session.json` and remove `/tmp/xtwork-verify-<run-id>/`. Cleanup never deletes `<evidenceDir>` and prints the surviving evidence files:

```sh
.agents/skills/verify-xtwork/scripts/control-xtwork.mjs cleanup --session /tmp/xtwork-verify-<run-id>/session.json
```

Run `cleanup` after failed runs as well so orphaned servers, browser daemons, or ports do not linger.

## Helpers

- [`.agents/skills/verify-xtwork/scripts/control-xtwork.mjs`](scripts/control-xtwork.mjs) is an executable Node script exposing:
  - `launch [--run-id <id>] [--repo-root <dir>] [--zero-channel] [--language zh-CN|en] [--evidence-dir <dir>]`
  - `doctor --session <path>`
  - `browser --session <path> <goto|reload|click|fill|press|wait|set-picker|text|count|attr|snapshot|screenshot|errors|state|close> [options]`
  - `api --session <path> <METHOD> <path> [--body <json>] [--timeout <ms>] [--out <path>]`
  - `cleanup --session <path>`

## Isolation

Multiple verification runs can execute side by side when each uses a distinct `--run-id`. Each run owns its own `/tmp/xtwork-verify-<run-id>/` state tree, ephemeral loopback ports for server, mock LLM, and browser daemon, and separate `<repo-root>/.build/verify-evidence/<run-id>/` directory. Never point verification at `~/Library/Application Support/Xtwork-v2`.
