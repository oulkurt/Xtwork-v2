---
name: verify-plugin-host-formal
description: Formally model-check the Go plugin-host concurrent lifecycle and capability-isolation protocol (plugin-host/host.go and manifest rules) with TLA+/TLC. Use whenever modifying plugin-host/host.go, plugin-host/worker_client.go, plugin-host/folder.go, or plugin-host/internal/plugins/manifest.go, or auditing concurrency races across tools.invoke, plugins.reload, plugins.uninstall, plugins.setEnabled, plugins.setFolder, and crash circuit-breaking.
---

# Formally Verify `plugin-host` Lifecycle and Capability Isolation

`plugin-host` executes untrusted local JavaScript plugins inside an isolated worker process while `h.serve()` dispatches up to 64 concurrent RPC goroutines alongside background schedule and idle-eviction loops. A bug in its two-lock protocol (`h.mu` + per-plugin `p.opMu`) can execute a tool after uninstall, leak an unreachable worker process, resurrect deleted plugin files on disk, or bypass `confirm: true` approval.

## Coverage and Sync Record

- **Sync commit:** `2c352380e306fc40090ee57e61115fb8ded85f12`
- **Covered files and functions:**
  - `plugin-host/host.go`: `dispatchToolInvoke` (`L1515-L1569`), `invokePlugin` (`L2025-L2088`), `recordCrash` (`L2090-L2118`), `reloadPlugin` (`L1320-L1467`), `uninstallPlugin` (`L1469-L1513`), `setEnabled` (`L1070-L1166`), `setFolder` (`L1168-L1232`), `evictIdleWorkers` (`L862-L887`)
  - `plugin-host/internal/plugins/manifest.go`: `validateManifest` (`L278-L280`, requiring `"agent.tools"` whenever `contributes.tools` is non-empty)
- **Check whether a change touches verified code:**

```sh
git diff 2c352380e306fc40090ee57e61115fb8ded85f12 -- plugin-host/host.go plugin-host/internal/plugins/manifest.go
```

If that diff is non-empty, inspect whether any lock boundary, state transition, guard, or manifest rule changed before trusting a pass. Move the sync commit above forward **only** after confirming `spec/PluginHostLifecycle.tla` still describes the code at the new commit.

## Properties Checked

| Invariant | Plain-English Property | User Harm if Broken | Baseline at `2c35238` |
| --- | --- | --- | --- |
| `NoRunningWithoutFolderGrant` | A plugin declaring `fs.folder` is never enabled or running a worker when no folder is bound or `fs.folder` is revoked. | Plugin could run or expose folder tools without an explicitly authorized user folder. | **HOLDS** |
| `NoEnabledWithPendingCaps` | A plugin with unapproved pending capabilities is never enabled or running a worker. | Reloading a plugin with escalated permissions could silently execute new capabilities without user consent. | **HOLDS** |
| `NoOrphanedWorkerWhenDisabledOrFailed` | An installed plugin that is disabled or tripped into `failed` state has no live worker process. | Disabled or crash-looping plugins keep consuming resources and holding sandbox handles. | **HOLDS** |
| `NoInvokeWhenDisabledOrFailed` | An installed plugin never runs a worker invocation while disabled or circuit-broken in `failed` state. | Turning off or circuit-breaking a misbehaving plugin fails to stop tool execution. | **HOLDS** |
| `NoInvokeAfterUninstall` | An uninstalled plugin never starts a worker or executes a tool call, and never leaks a worker outside `h.plugins`. | A plugin the user just uninstalled still executes code and leaks an unkillable zombie worker process that `h.close()` and idle eviction cannot reach. | **VIOLATED (real bug)** |
| `NoReloadResurrectionAfterUninstall` | Reloading a local plugin concurrently with uninstalling it never rewrites `installedDir/<id>` back to disk after uninstall. | Deleted plugin files reappear on disk and reload automatically on the next host restart. | **VIOLATED (real bug)** |
| `NoUnconfirmedToolExecution` | A tool call without approval never executes after a concurrent reload upgrades that tool to `confirm: true`. | Security-sensitive tools upgraded to require explicit confirmation execute without approval. | **VIOLATED (real bug)** |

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

Always read every TLA+ check result with the **`/statechart`** skill against [`spec/PluginHostLifecycle.tla`](spec/PluginHostLifecycle.tla), [`spec/PluginHostLifecycle.cfg`](spec/PluginHostLifecycle.cfg), and [`spec/PluginHostLifecycle.view.mjs`](spec/PluginHostLifecycle.view.mjs). `/statechart` translates every invariant violation into its shortest plain-English path and draws the state transition diagram when checking the bounded model (490 distinct states on baseline, within the full-graph budget).

## Model-to-Code Mapping

Every indivisible TLA+ action corresponds to one lock-delimited step in `plugin-host/host.go`:

- `DispatchToolCheck` -> `dispatchToolInvoke` (`host.go:1520-1546`): acquires `h.mu`, validates `inHost`, `enabled`, `state != "failed"`, `confirm/approved`, then **unlocks `h.mu`** before calling `invokePlugin`.
- `InvokeRejectDisabledOrFailed` / `InvokeEnterAndStart` -> `invokePlugin` (`host.go:2026-2062`): acquires `p.opMu`, acquires `h.mu`, checks only `plugin.enabled` and `plugin.snapshot.State == "failed"`, unlocks `h.mu`, starts worker (`startWorker`), and calls `w.invoke`.
- `InvokeFinishOk` / `InvokeFinishCrash` -> `invokePlugin` (`host.go:2064-2087`) and `recordCrash` (`host.go:2090-2118`): updates `lastUsed`, or closes worker and records a crash that trips `"failed"` at `CrashThreshold`.
- `ReloadStageRequireConfirm` / `ReloadStageAddCap` -> `reloadPlugin` (`host.go:1321-1378`): acquires `h.mu`, finds local `p`, **unlocks `h.mu`**, and stages + validates the new manifest without holding `h.mu` or `p.opMu`.
- `ReloadCommit` -> `reloadPlugin` (`host.go:1408-1466`): acquires `p.opMu`, closes `p.worker`, runs `swapDirectoryAtomic(stagingDir, installDir, h.installedDir)`, then acquires `h.mu` to update `p.manifest`, `p.grantedCapabilities`, `p.enabled`, and `h.catalog`.
- `UninstallLookup` -> `uninstallPlugin` (`host.go:1470-1481`): acquires `h.mu`, checks local `p`, **unlocks `h.mu`**.
- `UninstallCommit` -> `uninstallPlugin` (`host.go:1485-1512`): acquires `p.opMu` and `h.mu`, closes `p.worker`, removes `p` from `h.plugins`, deletes `installedDir/<id>`, and leaves `p.enabled` unchanged.
- `SetEnabledFalse` / `SetEnabledTrue` / `SetEnabledApprove` -> `setEnabled` (`host.go:1095-1166`).
- `SetFolderClear` / `SetFolderBind` -> `setFolder` (`host.go:1201-1231`).
- `EvictIdleWorker` -> `evictIdleWorkers` (`host.go:862-887`).

## Baseline Findings (Verified on `2c35238` in Real Go Code)

All three violations below were replayed against unmodified `plugin-host/host.go` using real concurrent `h.dispatch()` RPCs:

1. **`NoInvokeAfterUninstall` (4 steps):** `dispatchToolInvoke` passes `h.mu` check (`host.go:1520-1529`) -> `uninstallPlugin` looks up `p` -> `uninstallPlugin` deletes `p` from `h.plugins` and deletes `installedDir/<id>` without setting `p.enabled = false` (`host.go:1485-1509`) -> queued `dispatchToolInvoke` enters `invokePlugin` (`host.go:2026-2062`), observes `p.enabled == true`, spawns a new worker on the uninstalled `p`, executes the tool successfully, and leaks `p.worker` outside `h.plugins`.
2. **`NoReloadResurrectionAfterUninstall` (4 steps):** `reloadPlugin` looks up `p` and stages `sourceDir` (`host.go:1321-1358`) -> `uninstallPlugin` looks up `p` -> `uninstallPlugin` removes `p` from `h.plugins` and deletes `installedDir/<id>` -> queued `reloadPlugin` acquires `p.opMu` and executes `swapDirectoryAtomic` (`host.go:1419`), recreating `installedDir/<id>` on disk after uninstall.
3. **`NoUnconfirmedToolExecution` (4 steps):** `dispatchToolInvoke` (`approved: false`) passes `if tool.confirm && !call.Approved` while `confirm == false` (`host.go:1520-1546`) -> `reloadPlugin` stages a v2 manifest flipping `confirm: true` -> `reloadPlugin` commits the new manifest (`pending` is empty, so `p.enabled` stays `true`) -> queued `dispatchToolInvoke` enters `invokePlugin` (`host.go:2026-2062`) and runs the v2 tool with `approved: false`.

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

- **Bounds:** `1` local functional plugin declaring `fs.folder` + `agent.tools`, `CrashThreshold = 1` (models the 5-crash circuit breaker transition cleanly within 490 distinct states), `MaxInvokes = 2`, at most `1` concurrent `dispatchToolInvoke`, `1` concurrent `reloadPlugin`, and `1` concurrent `uninstallPlugin` alongside `setEnabled`, `setFolder`, and `evictIdleWorkers`.
- **Not covered by this model:** filesystem symlink/path confinement in `plugin-host/folder.go` and `views.asset`, JS runtime sandbox enforcement in `plugin-host/runtime.go`, JSON-RPC wire framing/sequence validation in `plugin-host/worker.go` and `worker_client.go`, `installPlugin` directory races, multi-plugin 128-tool catalog caps, and `dispatchViewCall`/`runSchedules`/`context*` callers (which enter the same `invokePlugin` path and inherit the uninstall race).
