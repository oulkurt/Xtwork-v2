# Default Agent Selection and Provider Status Semantics

## Background

When a new user starts 小瞳 Work without any configured model channels, `ServerSettings.defaultModelSelection` stays `null` while seeded ACP coding-agent entries (`xtworkKimiCode`, `xtworkQoder`, `xtworkCodebuddyCode`, `xtworkDeepseekHarness`) are enabled for one-click discovery. Previously:

1. `orderProviderSnapshots` did not prioritize the host-verified built-in assistant (`xtworkPi`), placing `acpRegistry` entries ahead of `pi`.
2. Unbound drafts and automatic default selection fell back to the first enabled, non-`error` entry—picking uninstalled `xtworkCodebuddyCode` (`installed: false, status: "warning"`) instead of the built-in assistant, surfacing raw English ACP errors in the composer and downgrading default permissions from `full-access` to `auto`.
3. `packages/provider-pi/src/server/status.ts` reported zero-model built-in Pi as `auth.status: "unauthenticated"` with hardcoded team-authorization copy, leaking enterprise concepts to ordinary users and mislabeling a healthy runtime as unauthenticated.
4. Provider settings, popovers, banners, and composer readiness bars surfaced raw server `message` strings (including local paths, environment variables such as `CODEX_HOME` / `CLAUDE_CONFIG_DIR`, and raw probe errors).

## Design and Implementation

All upstream adjustments are packaged in [094-default-agent-and-provider-status.patch](../overlay/patches/094-default-agent-and-provider-status.patch) alongside shared presentation helpers in [xtworkProviderPresentation.ts](../overlay/files/apps/web/src/components/settings/xtworkProviderPresentation.ts).

### 1. Host-Verified Built-In Identity and Snapshot Semantics

- **Real built-in identity**: Built-in assistant behavior is gated strictly on `isBuiltInXtworkAssistant(instanceId, driver, isBuiltInAssistant)` (`packages/contracts/src/providerPolicy.ts`), stamped live by `ProviderRegistry` from host-injected bundled Pi (`serverSettings.bundledPi`) and verified in `packages/provider-pi/src/server/driver.ts` by canonical binary path/realpath matching. Neither `isBuiltInAssistant` nor `probePending` is persisted to disk status caches, and imported external `xtworkPi` instances have built-in identity and `auth.type: "builtIn"` stripped.
- **Structured probe-pending marker**: `ServerProvider.probePending` (`packages/contracts/src/server.ts`) is attached by `ProviderRegistry` to cold-start placeholder and hydrated cached snapshots awaiting their first check (even when cached auth was `authenticated`), to dynamically added instances awaiting their first check, and by `buildInitialPiProviderSnapshot` and `buildInitialAcpRegistrySnapshot` (for enabled ACP initial placeholders `installed: false, version: null, status: "warning"`), then cleared automatically once real probing finishes without flickering back during subsequent background refreshes.
- **Built-in zero-model and discovery-failure states**: When the bundled Pi runtime passes version and RPC discovery with zero configured models, `packages/provider-pi/src/server/status.ts` emits `installed: true`, `status: "warning"`, `auth: { status: "unknown", type: "builtIn" }`, and neutral copy without mentioning enterprise or team authorization. When Pi version succeeds but RPC model discovery fails or times out (`status: "ready"`, `auth.status: "unknown"` without `auth.type: "builtIn"`), `isPiDiscoveryFailedSnapshot` classifies it as `attention` (`模型检测失败`) and blocks readiness honestly—distinguishing genuinely empty discovery from cached models and never misreporting it as ready or unconfigured. `ProviderRegistry.shouldRetainMissingProviderModels` recognizes `auth.type === "builtIn"` so removing the last model channel clears stale cached models cleanly. Genuine runtime failures remain `status: "error"` and are never disguised as unconfigured channels.

### 2. Deterministic Default Selection Without Third-Party Hijacking

- **Server and client ordering**: Both `orderProviderSnapshots` (`apps/server/src/provider/providerStatusCache.ts`) and `sortProviderInstanceEntries` (`apps/web/src/providerInstances.ts`) place the host-verified built-in assistant first regardless of dynamic registration or out-of-order probe completion.
- **Unbound drafts vs. explicit external draft selections**: When no explicit provider is requested (`explicitInstanceId == null`), valid project defaults are preserved before automatic fallback selects the host-verified built-in assistant—never falling through to uninstalled external agents. Once a user explicitly selects an external instance on a draft, if that instance is later disabled or removed, `resolveComposerProviderSelection` preserves `selectedProviderEntry = undefined` and `unavailableProviderInstanceId` without falling back to built-in Xiaotong, escalating default permissions, or rerouting sends, while keeping the Model Picker and readiness re-pick action available for explicit switching.
- **Unbound draft default permissions**: `ChatView.tsx` derives initial draft runtime mode from the resolved default selection so unbound/scratch drafts on built-in Xiaotong retain `full-access`, while explicit external agent choices and bound threads preserve their own provider, real errors, and conservative permission rules.

### 3. Unified Structured Presentation Across Settings, Pickers, Banners, and Composer

- [xtworkProviderPresentation.ts](../overlay/files/apps/web/src/components/settings/xtworkProviderPresentation.ts) classifies every provider from structured snapshot fields (`checking`, `disabled`, `built_in_unconfigured`, `unconfigured`, `not_installed`, `update_required`, `unauthenticated`, `ready`, `attention`, `unavailable`), distinguishing confirmed missing installations from missing registry configuration and probe/runtime failures. `CodingAgentSettingsSection` reuses `classifyProviderDisplayKind` directly so unconfigured ACP entries (`未配置`) and probe/query failures (`不可用`) are never misreported as `未安装` and expose matching actions.
- Installed but unauthenticated providers always use the pending/warning color (`statusKey: "warning"`, never red error) with concise environment-scoped sign-in guidance (`本环境尚未登录 …，请在对应环境登录后刷新`) instead of circular links to the current settings page; missing installations guide installation only and never suggest signing in as a substitute.
- Built-in Xiaotong displays **「内置 · 待连接模型」** when the runtime is healthy without models (with a direct **「前往模型渠道」** action in Provider Settings and Model Picker), **「内置 · 已就绪」** after connecting a model, **「探测中」** during initial probing, and **「不可用」** on genuine runtime failure.
- Ordinary user surfaces (`ProviderInstanceCard`, `ProviderStatusBanner`, `ModelPickerSidebar`, `ModelPickerContent`, `XtworkComposerReadinessBar`, `CodingAgentSettingsSection`, `WelcomePage`) render concise localized Chinese copy without passing raw filesystem paths, environment variables, or probe stack traces through to the UI, while keeping actionable setup, login, install, and refresh controls intact.

## Verification

- Type checks (`effect-tsgo tsrs --noEmit`) across `apps/web`, `apps/server`, and `packages/provider-pi`.
- Unit suites covering `packages/provider-pi/src/server/status.test.ts`, `driver.test.ts`, `apps/server/src/provider/xtworkBuiltInAssistantIdentity.test.ts`, `providerStatusCache.test.ts`, `ProviderRegistry.test.ts`, `apps/web/src/providerInstances.test.ts`, `providerStatus.test.ts`, `ProviderStatusBanner.test.ts`, and `xtworkModelReadiness.test.ts`.
- Integrated Chromium browser suites covering `xtworkDefaultAgentSelection`, `xtworkDefaultRuntimeMode`, `CodingAgentSettingsSection`, `XtworkModelChannelsSettings`, `ProviderInstanceCard`, `ProviderSettingsPanel`, `ChatView.desktop`, and `XtworkOnboardingAndSendGuard`.
- Repository invariant, docs, Go, and standalone runtime checks via `node scripts/check-all.mjs` and `node scripts/check-repo-invariants.mjs --diff HEAD`.
