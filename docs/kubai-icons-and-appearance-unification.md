# Kubai icons and appearance palette unification

## Overview

All system UI icons across the WebView frontend and bundled plugin panels use Kubai Icons Line (`kubai-icons@0.23.1`, MIT) with Appearance palette color derivation and delegated spring hover motion (`trigger="auto"`). Appearance settings provide a live icon style switch between `柔和填充` (`solid-tint`, default) and `纯线条` (`outline`). Spacious empty-state screens use palette-tinted Kubai Layered hero icons (`>= 30px`) derived from `var(--ring)`. Third-party brand marks ([model-channel-provider-icons.md](model-channel-provider-icons.md)), procedural bot avatars, and OS bundle icons remain unchanged.

The built-in Appearance palettes retain their Chinese labels (`纸白`, `花瓣`, `草甸`, `潮汐`, `暖杏`, `暮色`) using pure solid colors without window gradient washes, paired with an edge-to-edge layout whose pages and inline split panels keep rounded corners with zero outer margin and zero drop shadow.

## Architecture

### Pre-bundled vendor sidecar

Upstream builds enforce `pnpm install --frozen-lockfile`, and repository invariants forbid patches from modifying `pnpm-lock.yaml`. The icon kit follows the same sidecar build model as `vault-editor/`:

- [kubai-icons-kit/package.json](../kubai-icons-kit/package.json) pins `kubai-icons@0.23.1`, `kubai-icons-react@0.23.1`, and `esbuild@0.28.2`.
- [kubai-icons-kit/build.mjs](../kubai-icons-kit/build.mjs) compiles [kubai-icons-kit/src/compatRuntime.mjs](../kubai-icons-kit/src/compatRuntime.mjs) into `dist/runtime.mjs`, compiles [kubai-icons-kit/src/heroIcons.mjs](../kubai-icons-kit/src/heroIcons.mjs) into `dist/hero.mjs` (plus `dist/hero.d.ts`), emits tree-shakable per-icon modules for all 1,444 Kubai Line icons under `dist/icons/`, exports both `Name` and `NameIcon` forms plus the 64 Lucide compatibility aliases in [kubai-icons-kit/src/aliasMap.mjs](../kubai-icons-kit/src/aliasMap.mjs), exports `icons` from a separate `dist/icons-map.mjs` for dynamic lookup, and generates `dist/todo-plugin-icons.json`.
- [scripts/prepare.mjs](../scripts/prepare.mjs) builds `kubai-icons-kit/`, copies `dist/` into `apps/web/src/vendor/kubai`, and adds a Vite `resolve.alias` rule for `/^lucide-react$/` in `apps/web/vite.config.ts`. All upstream and overlay imports of `lucide-react`, including `lucideIconByName.ts` and `createLucideIcon`, resolve through this single boundary without patching upstream callers.

### Appearance palette color binding and icon style switch

- [overlay/patches/061-kubai-icons-theme.patch](../overlay/patches/061-kubai-icons-theme.patch) and [overlay/patches/062-solid-edge-rounded-appearance.patch](../overlay/patches/062-solid-edge-rounded-appearance.patch) bind Kubai Line CSS custom properties in `apps/web/src/index.css` across `:root`, `[data-app-sidebar]`, `html[data-xtwork-surface-frame] [data-slot="sidebar-inset"]`, `html[data-xtwork-surface-frame] [data-workspace-area="settings"]`, `html[data-xtwork-surface-frame] [data-testid="plugin-dock-host"]`, and raised popover/card/dialog containers:
  - `--kl-bg: var(--background)` (or `--popover` / `--card` on raised panels)
  - `--kl-fill: color-mix(in oklab, var(--ring, var(--primary)) 18%, transparent)`
  - `--kl-light: color-mix(in oklab, var(--ring, var(--primary)) 54%, currentColor)`
  - `--kd-b: color-mix(in oklab, var(--ring, var(--primary)) 34%, var(--background))`
- Filled primary and destructive buttons override `--kl-fill` and `--kl-light` to `currentColor` mixes so icons keep contrast on solid accent fills.
- Icons with explicit semantic text classes (such as `text-destructive`, `text-warning`, `text-success`, or Tailwind color utilities) derive `--kl-fill` from their own `currentColor`, and `svg.kubai-line.fill-current` sets `--kl-fill: currentColor`.
- [overlay/files/apps/web/src/lib/iconStylePreference.ts](../overlay/files/apps/web/src/lib/iconStylePreference.ts) stores the user's `solid-tint` or `outline` choice under `xtwork:icon-style:v1` and toggles `data-xtwork-icon-style="outline"` on `document.documentElement` (also restored synchronously in `apps/web/index.html` before first paint). When set to `outline`, CSS clears `--kl-fill` to `transparent` across normal controls, filled buttons, and semantic icons while keeping `svg.kubai-line.fill-current` filled.
- [overlay/files/apps/web/src/components/settings/XtworkIconStyleRow.tsx](../overlay/files/apps/web/src/components/settings/XtworkIconStyleRow.tsx) exposes the live `柔和填充` / `纯线条` switcher under Appearance → Interface (indexed as `setting-icon-style` in settings search).

### Solid palettes and edge-to-edge rounded layout

- [overlay/files/apps/web/src/appearancePalettes.ts](../overlay/files/apps/web/src/appearancePalettes.ts) defines pure solid `canvas`, `sidebar`, `surface`, `text`, `accent`, and `selection` seeds for all 6 built-in themes (`纸白`, `花瓣`, `草甸`, `潮汐`, `暖杏`, `暮色`) in light and dark modes with zero gradient washes.
- [overlay/patches/062-solid-edge-rounded-appearance.patch](../overlay/patches/062-solid-edge-rounded-appearance.patch) removes gradient `wash` rules from `index.html`, `themePalette.ts`, `ThemePreviewCircles.tsx`, `ThemeWireframe.tsx`, and `index.css`, and replaces the floating-card margin/border/shadow frame with `html[data-xtwork-surface-frame]`:
  - Zero outer margin (`margin: 0`) on `[data-slot="sidebar-inset"]` (both expanded and collapsed sidebar states), `[data-workspace-area="settings"]`, and inline `[data-testid="plugin-dock-host"]`.
  - Zero outer border and zero drop shadow (`border: 0; box-shadow: none`).
  - Rounded corners (`--xtwork-pane-radius: clamp(10px, calc(var(--xtwork-window-radius, 22px) - 8px), 16px)`) on main pages, settings pages, and every page inside a split (`[data-workspace-area="conversation"]`, inline `[data-preview-panel-mode="inline"]`, and `[data-testid="plugin-dock-host"]`).

### Palette-matched Kubai Layered hero icons

- [overlay/files/apps/web/src/components/ui/KubaiHeroIcon.tsx](../overlay/files/apps/web/src/components/ui/KubaiHeroIcon.tsx) renders curated Kubai Layered animated icons (`file-text`, `lightbulb`, `message-circle`, `search`) at 30px–38px tinted with `color="var(--ring, var(--primary))"` so their gradients, outlines, and shadows follow the active Appearance palette.
- Used exclusively on spacious empty states in [overlay/files/apps/web/src/components/vault/VaultView.tsx](../overlay/files/apps/web/src/components/vault/VaultView.tsx), [overlay/files/apps/web/src/components/feedback/XtworkFeedbackBoard.tsx](../overlay/files/apps/web/src/components/feedback/XtworkFeedbackBoard.tsx), and [overlay/files/apps/web/src/components/team/XtworkTeamView.tsx](../overlay/files/apps/web/src/components/team/XtworkTeamView.tsx).

### Plugin HTML unification under CSP

Bundled plugin HTML views enforce `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'` and cannot fetch external scripts:

- [overlay/files/apps/web/src/components/plugins/PluginViewFrame.tsx](../overlay/files/apps/web/src/components/plugins/PluginViewFrame.tsx) forwards `--ring` as `--icon-accent` and synchronizes `data-xtwork-icon-style` as `data-icon-style` both on initial `srcDoc` render and via `MutationObserver` `postMessage`.
- [kubai-icons-kit/src/pluginIcons.mjs](../kubai-icons-kit/src/pluginIcons.mjs) and [kubai-icons-kit/sync-plugin-icons.mjs](../kubai-icons-kit/sync-plugin-icons.mjs) keep all 24 inline SVGs in [plugins/todo/ui/todo.html](../plugins/todo/ui/todo.html) synchronized with Kubai Line `solid-tint` markup.
- [plugins/todo/ui/todo.html](../plugins/todo/ui/todo.html), [plugins/calendar/ui/calendar.html](../plugins/calendar/ui/calendar.html), and [plugins/obsidian/ui/obsidian.html](../plugins/obsidian/ui/obsidian.html) map `--icon-accent`, `--bg`, and `data-icon-style` to `--kl-bg`, `--kl-fill`, and `--kl-light`.

### Motion and accessibility

- Default adapter settings use `variant="solid-tint"`, `strokeWidth={1.75}`, and `trigger="auto"`.
- Hover motion attaches to the nearest enclosing interactive control (`button`, `a[href]`, `[role="tab"]`, `[role="menuitem"]`, `[role="switch"]`, `[data-kubai-trigger]`), keeps passive icons and state glyphs (`check`, `circle`, `dot`, `chevron-*`, `loader-*`) still, and respects `prefers-reduced-motion: reduce`.

## Verification

- Coverage audit: `node kubai-icons-kit/audit.mjs` verifies every `lucide-react` value import in `.build/t3code/apps/web/src` resolves in `kubai-icons-kit/dist/index.mjs`.
- Unit tests: [kubai-icons-kit/kubai-icons-kit.test.mjs](../kubai-icons-kit/kubai-icons-kit.test.mjs) validates alias integrity, `hero.mjs` Layered bundle, `icons` map isolation, and `todo.html` SVG parity.
- Browser tests: [overlay/files/apps/web/src/components/kubaiIconsAppearance.browser.test.tsx](../overlay/files/apps/web/src/components/kubaiIconsAppearance.browser.test.tsx) verifies rendered Kubai SVGs, aliases, `createLucideIcon`, `fill-current`, solid primary buttons, live light/dark Appearance palette updates, the `solid-tint` / `outline` switch, and Layered hero icons; `themePalette.browser.test.ts` verifies zero gradient washes, edge-to-edge zero-margin zero-shadow layout, and split-pane rounded corners.
