# No project workspace

## Overview

The No project workspace subsystem separates project-less conversation files from the application data directory (`AppData\Roaming\Xtwork-v2` on Windows and `Library/Application Support/Xtwork-v2` on macOS). New desktop installs default to `Documents/Xtwork`, users can switch the root folder to any drive or non-Git directory without restarting, each No project conversation receives a dated workspace with `outputs/`, `work/`, and `tmp/` subdirectories, and both the built-in agent and delegated coding agents receive runtime and prompt awareness of these directories.

## Root directory resolution and hot switching

Core path rules live in [scratchDirectory.ts](../overlay/files/apps/server/src/xtwork/scratchDirectory.ts) and are integrated across upstream services via [057-no-project-workspace.patch](../overlay/patches/057-no-project-workspace.patch).

- Desktop native Documents resolution lives in [documents_windows.go](../shell/documents_windows.go), [documents_other.go](../shell/documents_other.go), and [config.go](../shell/config.go). On Windows, `shell32.dll` `SHGetKnownFolderPath(FOLDERID_Documents)` resolves redirected Documents folders (such as OneDrive or `D:\Documents`) and exports `XTWORK_DOCUMENTS_DIR` to the server.
- Default new desktop installs resolve to `<Documents>/Xtwork`. Standalone web and test runs without `XTWORK_DOCUMENTS_DIR` stay isolated under `<baseDir>/scratch`.
- `ServerSettings` persists `scratchDirectory`, `previousScratchDirectories`, and `scratchDirectoryPromptDismissed`.
- Changing `scratchDirectory` validates that the path is absolute, is not a filesystem root, and is outside any Git repository. Existing No project threads remain in place under their original directories and stay managed through `previousScratchDirectories` plus legacy `<baseDir>/scratch`.
- Updating `scratchDirectory` synchronizes the single `No project` project record and pushes `scratchWorkspaceRoot`, `scratchWorkspaceRoots`, and `defaultScratchDirectory` over the WebSocket `settingsUpdated` event so the client updates immediately without creating duplicate `No project` entries.

## Per-conversation directory layout and lifecycle

Each No project conversation lazily creates a dated folder on its first turn:

```text
<scratchDirectory>/
└── YYYY-MM-DD/
    └── <slug>-<id8>/
        ├── outputs/
        ├── work/
        └── tmp/
```

- `buildScratchThreadSlug` preserves Unicode letters (including Chinese), folds Latin diacritics, extracts URL hosts and paths, strips illegal Windows characters and trailing dots, rejects Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1` to `COM9`, `LPT1` to `LPT9`), clamps to 24 code points, and falls back to `chat`.
- Storage cleanup recognizes both the 2-level dated layout and legacy 1-level `<baseDir>/scratch/<folder>` directories. Empty `outputs/`, `work/`, and `tmp/` subdirectories do not block idle cleanup, empty `YYYY-MM-DD` containers are removed after their last session folder is deleted, and any file inside `outputs/`, `work/`, or `tmp/` protects the folder under the default keep rule.
- Missing dated folders are recreated with `outputs/`, `work/`, and `tmp/` on resume, and thread promotion supports promoting 2-level dated folders into full projects.

## Agent awareness

Agent awareness uses structural runtime controls paired with system-level instructions:

- Built-in Pi sessions running inside a non-Git folder containing `outputs/`, `work/`, and `tmp/` receive `TMPDIR`, `TMP`, `TEMP` pointed at `<session>/tmp`, plus `XTWORK_WORKSPACE_DIR`, `XTWORK_OUTPUTS_DIR`, `XTWORK_WORK_DIR`, `XTWORK_TMP_DIR`, and `XTWORK_NO_PROJECT_SESSION=1`, forwarded through [launch.mjs](../runtime/pi/launch.mjs).
- The Pi MCP extension injects `<no_project_workspace>` in `before_agent_start` directly into the system prompt on every turn. This survives `/compact` compaction and preserves leading `/` slash-command expansion.
- Non-Pi providers (such as delegated Codex or Claude children running with `isolation: "shared"`) receive the same `<no_project_workspace>` block via `ProviderTurnStartService` and updated delegation guidance in [codingAgentDelegation.ts](../overlay/files/apps/server/src/xtwork/codingAgentDelegation.ts).
- Bundled skills and scripts avoid hardcoded `/tmp` paths, including [accept_changes.py](../runtime/pi/skills/docx/scripts/accept_changes.py) (`tempfile.gettempdir()` with `Path.as_uri()`) and [SKILL.md](../runtime/pi/skills/skill-creator/SKILL.md). Base agent rules are summarized in [system-prompt.md](../runtime/pi/system-prompt.md).

## Settings UI and first-time prompt

- Settings > General exposes the No project workspace section via [XtworkScratchDirectoryRow.tsx](../overlay/files/apps/web/src/components/settings/XtworkScratchDirectoryRow.tsx) with path validation, native `PickFolder` selection, and reset to default.
- First-time No project drafts (when `scratchDirectory` is unset and `scratchDirectoryPromptDismissed` is false) display a compact inline banner via [XtworkNoProjectDirectoryBanner.tsx](../overlay/files/apps/web/src/components/chat/XtworkNoProjectDirectoryBanner.tsx) offering `选择文件夹` and `保持默认`, persisting dismissal after either choice.

![First-time No project workspace banner](./screenshots/no-project-workspace/first-time-banner.png)

![No project workspace settings row](./screenshots/no-project-workspace/settings-directory-row.png)

## Verification

- Desktop shell Go tests: [config_test.go](../shell/config_test.go).
- Domain unit tests: [scratchDirectory.test.ts](../overlay/files/apps/server/src/xtwork/scratchDirectory.test.ts).
- Server integration tests covering desktop Documents defaults, hot switching, restore, and Git-repo rejection: [noProjectWorkspace.integration.test.ts](../overlay/files/apps/server/src/xtwork/noProjectWorkspace.integration.test.ts).
- Frontend unit and Chromium interaction tests: [XtworkNoProjectDirectoryBanner.test.ts](../overlay/files/apps/web/src/components/chat/XtworkNoProjectDirectoryBanner.test.ts) and [XtworkNoProjectDirectoryBanner.browser.test.tsx](../overlay/files/apps/web/src/components/chat/XtworkNoProjectDirectoryBanner.browser.test.tsx).
