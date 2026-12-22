# Desktop Composer Drafts Cross-Port Persistence

Desktop launches pick a fresh loopback port (`127.0.0.1:0`) on every startup in [backend.go](../shell/backend.go). Because browser `localStorage` is origin-scoped (`scheme + host + port`), drafts written under `t3code:composer-drafts:v1` in one run become unreachable after restart on a new port.

## Architecture

- **Desktop native state file**: [bridge.go](../shell/bridge.go) extends `Desktop.ReadClientState` / `Desktop.WriteClientState` with the `composer-drafts` state kind stored atomically (`0600` temp file + rename) at `<dataDir>/composer-drafts.json`, serialized by `clientStateMu`, with JSON validation and a 32 MiB payload limit.
- **Trusted preload bridge**: [preload.js](../shell/preload.js) exposes `window.desktopBridge.getComposerDrafts()` and `window.desktopBridge.setComposerDrafts(drafts)` only on the exact top-level trusted origin (`window.top === window && location.origin === init.origin`), without inlining draft payloads or base64 attachments into `preloadInit` or any inline script.
- **Store and startup initialization**: [078-desktop-composer-drafts.patch](../overlay/patches/078-desktop-composer-drafts.patch) adds optional `getComposerDrafts` / `setComposerDrafts` typings to `DesktopBridge`, uses the desktop bridge as the single persistence source in `composerDraftStore` while preserving the synchronous `localStorage` path on standard Web, preloads desktop drafts in `apps/web/src/main.tsx` before `startAppServices()` / `router.load()`, flushes clears and `pagehide` / `visibilitychange(hidden)` / `beforeunload` events, and verifies desktop persisted image attachments against disk.

## Error Handling

- **Read failure or corrupt file**: Treated as a failure (never as an empty draft table). Existing disk content is protected from overwrite while failed, and a deduplicated error toast with manual retry (`retryDesktopComposerDraftSync`) is surfaced without unbounded retry loops.
- **Write or clear failure**: Never silently swallowed and never marks the failed snapshot as saved. Image persistence verification flags unpersisted images in `nonPersistedImageIds`, and a deduplicated error toast distinguishes save failure vs. clear-not-persisted failure (warning that an old draft may reappear after restart until retry succeeds).
- **Privacy**: Draft text and attachments are stored strictly inside the active profile's `dataDir` and are never logged, sent to models, or exposed to untrusted origins or iframes.

## Supported Scope and Limitations

- **Supported**: Text drafts (including when no model is configured during onboarding), persisted image attachments (`dataUrl` rehydrated to `File`), uploaded file attachment references, needs-reattach file markers, draft thread sessions, thread/environment/profile isolation, and non-resurrection of sent or cleared drafts across desktop restarts on new random ports.
- **Known limitation**: Legacy drafts previously saved only in a prior random port's browser `localStorage` before upgrading cannot be automatically migrated, because the browser same-origin policy prevents a new port origin (`http://127.0.0.1:<newPort>`) from reading an older port's `localStorage`.
