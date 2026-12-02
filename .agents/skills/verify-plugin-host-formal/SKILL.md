---
name: verify-plugin-host-formal
description: Formally model-check the Go plugin-host concurrent lifecycle and capability-isolation protocol (plugin-host/host.go and manifest rules) with TLA+/TLC. Use whenever modifying plugin-host/host.go, plugin-host/worker_client.go, plugin-host/folder.go, or plugin-host/internal/plugins/manifest.go, or auditing concurrency races across tools.invoke, plugins.reload, plugins.uninstall, plugins.setEnabled, plugins.setFolder, and crash circuit-breaking.
---

# Formally Verify `plugin-host` Lifecycle and Capability Isolation

`plugin-host` executes untrusted local JavaScript plugins inside an isolated worker process while `h.serve()` dispatches up to 64 concurrent RPC goroutines alongside background schedule and idle-eviction loops. A bug in its two-lock protocol (`h.mu` + per-plugin `p.opMu`) can execute a tool after uninstall, leak an unreachable worker process, resurrect deleted plugin files on disk, or bypass `confirm: true` approval.

## Coverage and Sync Record

- **Sync commit:** `01c5f0ca67fd2febbcb86d259dcfc6ababa06321`
- **Covered files and functions:**
  - `plugin-host/host.go`: `dispatchToolInvoke` (`L1618-L1698`), `invokePlugin` (`L2231-L2310`), `recordCrash` (`L2312-L2340`), `reloadPlugin` (`L1379-L1543`), `uninstallPlugin` (`L1545-L1616`), `setEnabled` (`L1102-L1214`), `setFolder` (`L1216-L1291`), `evictIdleWorkers` (`L894-L919`)
  - `plugin-host/internal/plugins/manifest.go`: `validateManifest` (`L278-L280`, requiring `"agent.tools"` whenever `contributes.tools` is non-empty)
- **Check whether a change touches verified code:**

```sh
git diff 01c5f0ca67fd2febbcb86d259dcfc6ababa06321 -- plugin-host/host.go plugin-host/internal/plugins/manifest.go
```

If that diff is non-empty, inspect whether any lock boundary, state transition, guard, or manifest rule changed before trusting a pass. Move the sync commit above forward **only** after confirming `spec/PluginHostLifecycle.tla` still describes the code at the new commit.

## Properties Checked

| Invariant | Plain-English Property | User Harm if Broken | Status at `01c5f0c` |
| --- | --- | --- | --- |
| `NoRunningWithoutFolderGrant` | A plugin declaring `fs.folder` is never enabled or running a worker when no folder is bound or `fs.folder` is revoked. | Plugin could run or expose folder tools without an explicitly authorized user folder. | **HOLDS** |
| `NoEnabledWithPendingCaps` | A plugin with unapproved pending capabilities is never enabled or running a worker. | Reloading a plugin with escalated permissions could silently execute new capabilities without user consent. | **HOLDS** |
| `NoOrphanedWorkerWhenDisabledOrFailed` | An installed plugin that is disabled or tripped into `failed` state has no live worker process. | Disabled or crash-looping plugins keep consuming resources and holding sandbox handles. | **HOLDS** |
| `NoInvokeWhenDisabledOrFailed` | An installed plugin never runs a worker invocation while disabled or circuit-broken in `failed` state. | Turning off or circuit-breaking a misbehaving plugin fails to stop tool execution. | **HOLDS** |
| `NoInvokeAfterUninstall` | An uninstalled plugin never starts a worker or executes a tool call, and never leaks a worker outside `h.plugins`. | A plugin the user just uninstalled still executes code and leaks an unkillable zombie worker process that `h.close()` and idle eviction cannot reach. | **HOLDS** |
| `NoReloadResurrectionAfterUninstall` | Reloading a local plugin concurrently with uninstalling it never rewrites `installedDir/<id>` back to disk after uninstall. | Deleted plugin files reappear on disk and reload automatically on the next host restart. | **HOLDS** |
| `NoUnconfirmedToolExecution` | A tool call without approval never executes after a concurrent reload upgrades that tool to `confirm: true`. | Security-sensitive tools upgraded to require explicit confirmation execute without approval. | **HOLDS** |

## Run the Check

Run the reproducible pinned TLC v1.7.4 check across every invariant:

```sh
.agents/skills/verify-plugin-host-formal/scripts/check-plugin-host.mjs
```

To check a single invariant (or print full TLC traces):

```sh
.agents/skills/verify-plugin-host-formal/scripts/check-plugin-host.mjs --invariant NoRunningWithoutFolderGrant
.agents/skills/verify-plugin-host-formal/scripts/check-plugin-host.mjs --invariant NoInvokeAfterUninstall --verbose
```

Always read every TLA+ check result with the **`/statechart`** skill against [`spec/PluginHostLifecycle.tla`](spec/PluginHostLifecycle.tla), [`spec/PluginHostLifecycle.cfg`](spec/PluginHostLifecycle.cfg), and [`spec/PluginHostLifecycle.view.mjs`](spec/PluginHostLifecycle.view.mjs). `/statechart` translates every invariant violation into its shortest plain-English path and draws the state transition diagram when checking the bounded model (373 distinct states at `01c5f0c`, within the full-graph budget).

## Model-to-Code Mapping

Every indivisible TLA+ action corresponds to one lock-delimited step in `plugin-host/host.go`:

- `DispatchToolCheck` -> `dispatchToolInvoke` (`host.go:1623-1652`): acquires `h.mu`, validates `inHost`, `!uninstalled`, `enabled`, `state != "failed"`, `confirm/approved`, captures `checkedRevision`, then **unlocks `h.mu`** before calling `invokePlugin`.
- `InvokeRejectAfterLock` / `InvokeEnterAndStart` -> `invokePlugin` (`host.go:2232-2280`) and `dispatchToolInvoke` callbacks (`host.go:1661-1682`): acquires `p.opMu`, acquires `h.mu`, checks `plugin.uninstalled || !plugin.enabled`, `plugin.snapshot.State == "failed"`, and `recheckLocked()` (`h.tools[call.Name]`, `agent.tools`, `cur.confirm && !call.Approved`, capturing any reloaded revision schema), unlocks `h.mu` to run `validateUnlocked()` while keeping `p.opMu`, re-acquires `h.mu` to mark `starting`, starts worker (`startWorker`), and calls `w.invoke`.
- `InvokeFinishOk` / `InvokeFinishCrash` -> `invokePlugin` (`host.go:2282-2309`) and `recordCrash` (`host.go:2312-2340`): updates `lastUsed`, or closes worker and records a crash that trips `"failed"` at `CrashThreshold`.
- `ReloadStageRequireConfirm` / `ReloadStageAddCap` -> `reloadPlugin` (`host.go:1380-1476`): acquires `h.mu`, finds local `p`, **unlocks `h.mu`**, and stages + validates the new manifest without holding `h.mu` or `p.opMu`.
- `ReloadRejectUninstalled` -> `reloadPlugin` (`host.go:1480-1487`): acquires `p.opMu` and `h.mu`, observes `p.uninstalled`, and returns `CodePathUnresolved` without closing a worker or running `swapDirectoryAtomic`.
- `ReloadCommit` -> `reloadPlugin` (`host.go:1480-1542`): acquires `p.opMu`, confirms `!p.uninstalled` under `h.mu`, closes `p.worker`, runs `swapDirectoryAtomic(stagingDir, installDir, h.installedDir)`, then acquires `h.mu` to update `p.manifest`, `p.grantedCapabilities`, `p.enabled`, and `h.catalog`.
- `UninstallLookup` -> `uninstallPlugin` (`host.go:1546-1557`): acquires `h.mu`, checks local `p`, **unlocks `h.mu`**.
- `UninstallCommit` -> `uninstallPlugin` (`host.go:1561-1589`): acquires `p.opMu` and `h.mu`, rejects already-uninstalled `p`, sets `p.uninstalled = true` and `p.enabled = false`, clears `p.worker`, closes worker and removes `installedDir/<id>` while holding `p.opMu`, then removes `p` from `h.plugins`, rebuilds catalog, and saves registry.
- `SetEnabledFalse` / `SetEnabledTrue` / `SetEnabledApprove` / `SetEnabledApproveWithoutFolder` -> `setEnabled` (`host.go:1139-1213`), guarding `p.uninstalled` under `p.opMu` and `h.mu` (including granting pending non-folder capabilities before returning `CodeFolderNotSelected` when `fs.folder` is unbound).
- `SetFolderClear` / `SetFolderBind` -> `setFolder` (`host.go:1254-1290`), guarding `p.uninstalled` and `fs.folder` under `p.opMu` and `h.mu`.
- `EvictIdleWorker` -> `evictIdleWorkers` (`host.go:894-919`), skipping `p.uninstalled` under `p.opMu` and `h.mu`.

## Resolved Baseline Findings (Fixed at `4969f0c` / `01c5f0c`)

All three violations originally found at `2c35238` were reproduced with concurrent Go `h.dispatch()` tests in `plugin-host/lifecycle_test.go` (`TestConcurrentInvokeAndUninstall`, `TestConcurrentReloadAndUninstall`, `TestConcurrentUnapprovedInvokeAndConfirmReload`, and `TestConcurrentSetEnabledAndSetFolderBehindUninstall`) and fixed at `4969f0c` (with unlocked revision-schema re-validation and deterministic barrier synchronization refined at `01c5f0c`):

1. **`NoInvokeAfterUninstall` (fixed):** `uninstallPlugin` now sets `p.uninstalled = true` and `p.enabled = false` under `p.opMu` + `h.mu`, and `invokePlugin` rejects `plugin.uninstalled || !plugin.enabled` under `p.opMu` + `h.mu` before starting a worker.
2. **`NoReloadResurrectionAfterUninstall` (fixed):** `uninstallPlugin` deletes `installedDir/<id>` while holding `p.opMu` before removing `p` from `h.plugins`, and `reloadPlugin` checks `p.uninstalled` under `p.opMu` + `h.mu` before running `swapDirectoryAtomic`.
3. **`NoUnconfirmedToolExecution` (fixed):** `dispatchToolInvoke` passes `recheckLocked` and `validateUnlocked` callbacks to `invokePlugin` so `h.tools[call.Name]`, `agent.tools`, and `cur.confirm && !call.Approved` are re-checked under `p.opMu` + `h.mu`, and any reloaded revision schema is validated under `p.opMu` after releasing `h.mu` before starting or invoking a worker.

## Telling a Real Bug from a Modeling Error

When TLC reports an invariant violation after a code change:

1. Read the shortest counterexample with `/statechart`.
2. Open every line in `plugin-host/host.go` named in the Model-to-Code Mapping for each step of the trace.
3. Check whether the real Go code actually allows each step's precondition and transition (including manifest validation in `plugin-host/internal/plugins/manifest.go`).
4. Replay the exact step sequence as a concurrent Go test calling `h.dispatch(...)` (using a short-lived slow tool call to hold `p.opMu` so the two competing RPCs queue deterministically).
   - If the real Go test reproduces the bad state, it is a **real bug**: fix the Go code (or report the finding without weakening the invariant).
   - If the real Go code blocks a step that the model permitted, it is a **modeling error**: tighten the TLA+ action guard to match the real Go code and re-run.

## Updating the Verification After Intentional Changes

1. Update `spec/PluginHostLifecycle.tla` so each lock acquisition/release matches the edited `plugin-host/host.go`.
2. Update `spec/PluginHostLifecycle.view.mjs` if new states or actions were added.
3. Run `.agents/skills/verify-plugin-host-formal/scripts/check-plugin-host.mjs` and read the result with `/statechart`.
4. Confirm every passing property can still fail on a broken scratch variant (such as removing the new guard), then drop the scratch change.
5. Update the Coverage and Sync Record commit hash above to the verified commit.

## Scope, Bounds, and Exclusions

- **Bounds:** `1` local functional plugin declaring `fs.folder` + `agent.tools`, `CrashThreshold = 1` (models the 5-crash circuit breaker transition cleanly within 373 distinct states), `MaxInvokes = 2`, at most `1` concurrent `dispatchToolInvoke`, `1` concurrent `reloadPlugin`, and `1` concurrent `uninstallPlugin` alongside `setEnabled`, `setFolder`, and `evictIdleWorkers`.
- **Not covered by this model:** filesystem symlink/path confinement in `plugin-host/folder.go` and `views.asset`, JS runtime sandbox enforcement in `plugin-host/runtime.go`, JSON-RPC wire framing/sequence validation in `plugin-host/worker.go` and `worker_client.go`, `installPlugin` directory races, multi-plugin 128-tool catalog caps, and `dispatchViewCall`/`runSchedules`/`context*` callers (which enter the same guarded `invokePlugin` path with per-caller `recheckLocked` callbacks).
