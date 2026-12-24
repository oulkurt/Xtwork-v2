# External Claude / Codex Environment Precedence and Trial Isolation

## Formal Environment Flow

- **Packaging** ([build-desktop.mjs](../scripts/build-desktop.mjs)): builds the formal `.app` without injecting `LSEnvironment` (`HOME`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`) into `Info.plist`.
- **Desktop shell** ([config.go](../shell/config.go), [backend.go](../shell/backend.go)): `backendEnvironment()` inherits the host environment unmodified, appends bundled Node `bin` to the end of `PATH`, and sets only Xtwork-owned variables.
- **Server startup** (`apps/server/src/os-jank.ts`): fills `HOME` only when unset and merges login-shell `PATH` ahead of inherited `PATH` while keeping bundled Node last.
- **Probe vs. runtime parity** ([095-external-cli-probe-env-parity.patch](../overlay/patches/095-external-cli-probe-env-parity.patch)):
  - **Codex** (`CodexDriver`, `CodexProvider`, `CodexAdapterV2`): `CODEX_HOME` precedence is `shadowHomePath` > `config.homePath` > instance `environment.CODEX_HOME` > `HostProcess.Environment.CODEX_HOME` > unset (`$HOME/.codex`). `withCodexAppServerClient` and `probeCodexCliVersion` default omitted `environment` to `HostProcess.Environment` and drop `extendEnv: true` so ambient `process.env` cannot leak into isolated probes, matching `CodexAdapterV2`. Unauthenticated guidance surfaces inherited `CODEX_HOME`.
  - **Claude** (`ClaudeDriver`, `ClaudeHome`, `ClaudeProvider`, `ClaudeAdapterV2`): `CLAUDE_CONFIG_DIR` precedence is `config.homePath` > instance `environment.CLAUDE_CONFIG_DIR` > `HostProcess.Environment.CLAUDE_CONFIG_DIR` > unset (`$HOME/.claude`). `ClaudeDriver.create`, `makeClaudeEnvironment`, and `checkClaudeProviderStatus` use `HostProcess.Environment` instead of raw `process.env`, matching `ClaudeAdapterV2`.

## Server Probe Status Contract

| Provider | Scenario | `installed` | `version` | `status` | `auth.status` | `message` |
| --- | --- | --- | --- | --- | --- | --- |
| Codex | CLI missing / non-executable binary | `false` | `null` | `"error"` | `"unknown"` | `Could not start Codex CLI (...)` |
| Codex | Explicit `CODEX_HOME` missing or non-directory | `true` | CLI version | `"error"` | `"unknown"` | `Codex app-server provider probe failed: Codex App Server process exited with code 1: Error: CODEX_HOME points to "...", but that path does not exist / is not a directory.` |
| Codex | `CODEX_HOME` unset or existing empty dir (not logged in) | `true` | CLI version | `"error"` | `"unauthenticated"` | `Codex CLI is not authenticated. Run \`codex login\` [with CODEX_HOME set to "..."] and try again.` |
| Codex | Authenticated / configured | `true` | CLI version | `"ready"` | `"authenticated"` | omitted |
| Codex | Runtime startup crash | `true` | version or `null` | `"error"` | `"unknown"` | `Codex app-server provider probe failed: ...` |
| Claude | CLI missing (`ENOENT`) | `false` | `null` | `"error"` | `"unknown"` | `Claude Agent CLI (\`claude\`) was not found on PATH.` |
| Claude | Binary non-executable / `--version` error | `true` | `null` | `"error"` | `"unknown"` | `Failed to execute Claude Agent CLI health check.` / `Claude Agent CLI is installed but failed to run.` |
| Claude | `CLAUDE_CONFIG_DIR` unset, empty, or auto-created (not logged in) | `true` | CLI version | `"error"` | `"unauthenticated"` | `Claude Code is not authenticated. Run \`claude auth login\` ...` |
| Claude | Authenticated / configured | `true` | CLI version | `"ready"` | `"authenticated"` | omitted (or version upgrade advisory) |
| Claude | Capability probe crash after `--version` ok | `true` | CLI version | `"warning"` | `"unknown"` | `Claude Agent CLI failed while checking account status.` |

## Isolated macOS Trial Bundle Checklist

Do not auto-create `CODEX_HOME` in formal server code to work around a missing trial directory. An isolated macOS trial copy must:

1. Refuse to overwrite any existing target `.app` or reuse an existing trial data directory.
2. Isolate bundle identity, URL scheme, executable name, and `Contents/Resources/brand.json` (`displayName`, `identifier`, `slug`, `scheme`) so MyGo's single-instance lock stays isolated.
3. Rewrite and verify all three Keychain service constants (`app.xtwork.model-channels`, `app.xtwork.im-bridge`, `app.xtwork.mcp-servers`) across `Contents/Resources/server/dist` and `Contents/Resources/im-bridge/dist` to trial-scoped names with zero formal leftovers.
4. Set full `LSEnvironment` (`HOME`, `CFFIXED_USER_HOME`, `XTWORK_DATA_DIR`, `T3CODE_HOME`, `XTWORK_IM_DATA_DIR`, `XTWORK_COMPANION_DIR`, `XTWORK_DOCUMENTS_DIR`, `TMPDIR`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GROK_HOME`, `PI_CODING_AGENT_DIR`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `XDG_RUNTIME_DIR`, `XTWORK_DISABLE_SYSTEM_PATH_PROBE=1`, `PATH`) and pre-create every referenced empty directory (`0700`) before launch, then ad-hoc re-sign and verify.
