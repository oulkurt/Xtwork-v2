# UI Choreography and UX Governance

## Overview

Xiaotong Work v2 shares one motion token system and interaction contract across Base UI primitives (`apps/web/src/components/ui/`, `apps/web/src/index.css` via [074-ui-ux-motion-polish.patch](../overlay/patches/074-ui-ux-motion-polish.patch)), first-party React overlays (`chat/`, `feedback/`, `leader/`, `planning/`, `plugins/`, `settings/`, `team/`, `usage/`, `vault/`), and all three bundled plugin iframes (`plugins/todo/ui/todo.html`, `plugins/calendar/ui/calendar.html`, `plugins/obsidian/ui/obsidian.html`), with zero external animation dependencies.

The system synthesizes four motion and interaction engineering disciplines — micro-interaction timing asymmetry, design-system semantic tokens, state-matrix completeness with instant keyboard focus rings, and restrained live AI result reveals — while preserving Xiaotong Work's brand, six themes, visual materials, Kubai icons, strict plugin iframe sandbox/CSP, and localization.

## Product-wide design and review principles（全产品设计与复审准则）

参考 [Vercel 的设计原则](https://vercel.com/design.md)，沿用小瞳 Work 的品牌、主题和无障碍规范。设计和复审时，用实际界面回答这十个问题。

1. **内容放得下吗？** 先看用户要完成什么。窄窗里，长渠道名不能挤掉模型数量。团队消息再长，也要能点到发送。
2. **第一眼能看懂主次吗？** 先让人看清当前状态和下一步操作。关掉动效和玻璃效果后也要清楚。
3. **文字能带出阅读顺序吗？** 用字号、字重和行高区分标题、正文和说明。连续变化的用量数字用等宽数字对齐。
4. **间距能看出归属吗？** 让说明靠近对应的开关。两组设置之间的距离要大于组内间距。
5. **看不出颜色也能分清状态吗？** 成功、失败和选中要有可见的文字、图标或形状提示，同时向读屏软件传达状态。
6. **这条边框分隔了什么？** 间距已经能分组时就去掉多余的框。保留清晰的输入边界和键盘焦点。
7. **动效解释了什么变化？** 用它回应操作或说明状态变化。结果一到就显示，开启“减少动态效果”后仍能看懂。
8. **展示的是实际产品吗？** 用真实组件展示有来源的内容，演示数据明确标注为模拟。不要编造进度或结果。
9. **遇到问题知道怎么办吗？** 用日常用语讲清发生了什么、接下来能做什么。例如“没能读取笔记，请重试。”
10. **删掉它会影响用户吗？** 去掉重复的提示和装饰，保留错误信息、重试入口和未保存内容的保护。

**新增图标按钮时，统一从 Kubai Icons 中选择与操作含义匹配的图标。** 接入方式沿用 [Kubai 图标与外观规范](kubai-icons-and-appearance-unification.md)。

## Single-source motion tokens and shared foundation

All base motion CSS custom properties live in one single source of truth inside `apps/web/src/index.css` (`:root` + `@media (prefers-reduced-motion: reduce)` via [074-ui-ux-motion-polish.patch](../overlay/patches/074-ui-ux-motion-polish.patch)), so both the full application and isolated UI browser tests resolve identical values without duplicate `:root` declarations overriding reduced-motion overrides:

- **Easing**: `--xtwork-ease-out: cubic-bezier(0.22, 1, 0.36, 1)`, `--xtwork-ease-in: cubic-bezier(0.4, 0, 1, 1)`, `--xtwork-ease-spring: cubic-bezier(0.34, 1.36, 0.64, 1)`.
- **Asymmetric interaction timings**:
  - Hover enter `--xtwork-dur-hover-in: 120ms` vs. hover exit `--xtwork-dur-hover-out: 200ms` (gated under `@media (hover: hover) and (pointer: fine)` so touch devices never get stuck hover states).
  - Pointer press `--xtwork-dur-press: 80ms` (`--xtwork-scale-press: 0.97` text controls, `--xtwork-scale-press-icon: 0.95` icon buttons) vs. pointer release `--xtwork-dur-release: 150ms` (split per CSS property in `.xtwork-button-motion` so releasing while still hovered runs `150ms` rather than shortening to `120ms`).
  - Overlays (`Dialog`, `AlertDialog`, `AppRouteModal`, `Menu`, `Select`, `Popover`, `PreviewCard`, `Combobox`, `Autocomplete`): `--xtwork-dur-overlay-enter: 200ms` vs. `--xtwork-dur-overlay-exit: 130ms` (`--xtwork-dur-exit: 130ms`). Base UI's `data-instant` (including `data-instant="dismiss"` on `Escape`) remains `0ms`.
  - Side sheets (`Sheet`): `--xtwork-dur-sheet-enter: 300ms` vs. `--xtwork-dur-sheet-exit: 200ms`.
  - Tooltips (`Tooltip`): `150ms` open vs. `70ms` close (`data-instant:duration-0` preserved for rapid tooltip group traversal).
  - Height disclosures (`.xtwork-collapse`, Base UI `CollapsiblePanel`, `.xtwork-spatial-collapse`): symmetric `--xtwork-dur-collapse: 220ms` open and close on `--xtwork-ease-out` (aligning the specification with actual grid/height animation behavior).
  - Icon swaps (`.xtwork-icon-swap` copy/check morph): `--xtwork-dur-swap-icon: 200ms`.
- **Shared overlay utilities (`overlay/files/apps/web/src/components/xtwork/`)**:
  - [xtworkMotion.css](../overlay/files/apps/web/src/components/xtwork/xtworkMotion.css): defines only overlay-specific helpers (`.xtwork-press:not([data-slot="button"]):not([aria-haspopup])`, `.xtwork-panel-enter-*`, `.xtwork-collapse` / `.xtwork-collapse-inner`, `.xtwork-chevron`, `.xtwork-icon-swap`, `.xtwork-shimmer-text`, `.xtwork-error-shake`, single-pseudo-element `.xtwork-ai-reveal`, `.xtwork-scroll-fade`, `.xtwork-tabular`, `.xtwork-cjk-heading`, `.xtwork-cjk-prose`, `.xtwork-squircle`, `.xtwork-avatar-*`) and reduced-motion / `forced-colors` fallbacks without re-declaring `:root` motion tokens.
  - [useDelayedBusy.ts](../overlay/files/apps/web/src/components/xtwork/useDelayedBusy.ts): exports only the visual display hook `useDelayedBusy` to prevent brief spinner/skeleton flashes. **Artificial business waiting (`runWithMinDuration`) is explicitly removed and prohibited**: network/IPC actions must return success and failure immediately without sleep padding, keeping only real in-flight guards (`disabled` + `aria-busy`), per-item pending state, and non-blocking visual indicators. Full-page loading skeletons must additionally check `loading && !hasData` so completed content or errors are never obscured by a lingering skeleton hold.
  - [xtworkErrorMessages.ts](../overlay/files/apps/web/src/components/xtwork/xtworkErrorMessages.ts): maps raw HTTP status codes (`401/403/404/408/409/413/429/5xx`) and network failures into Chinese/English recovery messages with optional local-draft safety reassurance (`draftPreserved`).
  - [useRovingTabIndex.ts](../overlay/files/apps/web/src/components/xtwork/useRovingTabIndex.ts): implements WAI-ARIA `horizontal`, `vertical`, and `both` (`ArrowLeft`/`ArrowRight`/`ArrowUp`/`ArrowDown`/`Home`/`End`) roving focus; radio groups that wrap or stack across viewports use `"both"`, while horizontal `tablist` strips keep `"horizontal"` so vertical page scroll stays unobstructed.
  - [useScrollEdgeFade.ts](../overlay/files/apps/web/src/components/xtwork/useScrollEdgeFade.ts) & [formatMiddleTruncatePath.ts](../overlay/files/apps/web/src/components/xtwork/formatMiddleTruncatePath.ts): dynamic horizontal scroll edge masks and root+tail preserving path truncation.
  - [xtworkVisualMaterials.ts](../overlay/files/apps/web/src/components/xtwork/xtworkVisualMaterials.ts) & [xtworkMaterials.css](../overlay/files/apps/web/src/components/xtwork/xtworkMaterials.css): persist and hydrate user-selectable chat message bubble materials (`solid`, `cirrus`, `gradient`, `skeuo`, `aqua`) and floating card / overlay surface materials (`standard`, `liquid-glass`) with full `prefers-reduced-motion`, `prefers-reduced-transparency`, and `forced-colors` fallbacks.

## State-matrix, focus-ring, and reduced-motion contracts

1. **Instant keyboard focus rings (`0ms`)**: Tailwind v4 `focus-visible:ring-*` renders via `box-shadow`. Interactive primitives (`Button`, `Switch`, `MenuCheckboxItem`, `SelectTrigger`, `Checkbox`, `Radio`, `Input`, `Textarea`, `InputGroup`, `NumberFieldGroup`, `Toggle`, `Badge`, `ScrollArea`, `Calendar`, `AutocompleteClear`, `Toast` close orb, `.settings-slider`) must never include `box-shadow` or `transition-shadow` in their transition lists.
2. **No `transition-all` and no permanent `will-change: scale`**: Every transition declares explicit properties (`opacity`, `scale`, `background-color`, `border-color`, `color`, `width`, `height`, `grid-template-rows`). Regular buttons omit resting `will-change` to avoid unnecessary stacking contexts and GPU layers in long lists.
3. **No double-scaling on `Button`**: `Button` natively owns press scaling via `.xtwork-button-motion` (skipping `[aria-haspopup]` triggers). Overlay helper classes (`.xtwork-press`, `.xtwork-feedback-press`, `.xtwork-team-press`) exclude `:not([data-slot="button"]):not([aria-haspopup])` and are omitted from `<Button>` JSX call sites.
4. **Specificity-safe `prefers-reduced-motion`**: All scale/translate active states, overlay starting/ending scale/translate transforms, overlay exit duration overrides (`motion-safe:data-ending-style:duration-*`), Checkbox SVG stroke-draw (`stroke-dashoffset`), Radio spring dot scaling, rotating chevrons, progress-bar width transitions, hover swatch zooms, and post-release swipe translation live strictly inside `@media (prefers-reduced-motion: no-preference)` / Tailwind `motion-safe:` so reduced-motion mode never suffers CSS specificity leaks (while `data-instant:duration-0! data-instant:transition-none!` and explicit `transitionDurationMs={0}` retain highest priority). Base/reduced-motion states keep clear opacity/color transitions (`100–120ms`) and instant crisp selection indicators. Every infinite spinner, pulse, and skeleton (including Vault CM6 `.cm-vault-image-skeleton`, `settings-search-target-pulse`, mobile view-transitions, and all overlay icons) stops animation under `prefers-reduced-motion: reduce`.
5. **Base UI positioning safety**: Floating UI positioning `transform` on `Positioner` elements is never overridden by popup scale animations. `Menu`, `Select`, `Combobox`, `Autocomplete`, and `Popover` use `renderClosingPositioner` + `data-ending-style:pointer-events-none` on `Positioner`, animate only `scale` + `opacity` on `Popup` around `origin-(--transform-origin)`, preserve `data-instant` instant transitions, and use subtler `scale-[0.985]` when `Select` aligns the selected item directly over its trigger (`data-side="none"`).

## Choreography timeline and stillness contract

| Surface | Element | Timing | Motion | Reduced motion |
| --- | --- | --- | --- | --- |
| Buttons & tactile controls | `.xtwork-button-motion`, `.xtwork-press` | Hover `120ms` in / `200ms` out; press `80ms` / release `150ms` | Color/border + `scale(0.97)` text / `scale(0.95)` icon | Color/border `120ms`, no scale |
| Dialogs & route modal (`Dialog`, `AlertDialog`, `AppRouteModal`) | Backdrop + Popup | `200ms` open / `130ms` close (`--xtwork-ease-out`) | Backdrop opacity; popup `scale(0.96 -> 1)` + opacity | Opacity `120ms`, no scale/translate |
| Menus, Selects, Popovers, Combobox, Autocomplete, PreviewCard | `Popup` (`origin-(--transform-origin)`) | `200ms` open / `130ms` close (`0ms` on `data-instant`) | `scale(0.97 -> 1 -> 0.99)` (`0.985` for aligned `Select`) + opacity | Opacity `120ms`, no scale |
| Side sheets (`Sheet`) | Backdrop + Sheet popup | `300ms` open / `200ms` close (`--xtwork-ease-out`) | Edge slide + opacity | Opacity `120ms`, no slide |
| Tooltips (`Tooltip`) | `TooltipPopup` | `150ms` open / `70ms` close (`0ms` on `data-instant`) | `scale(0.98 -> 1)` + opacity | Opacity `100ms`, no scale |
| Toasts (`Toasts`, `AnchoredToasts`) | Stacked / anchored `Toast.Root` | Stacked `300ms` in / `200ms` out; anchored `180ms` / `120ms` | Edge slide / origin scale + opacity; copy icon morph | In-place opacity `100–120ms`, no slide |
| Selection controls (`Checkbox`, `Radio`, `Switch`) | Indicator / Thumb | `150–200ms` (`--xtwork-ease-out` / `--xtwork-ease-spring`) | Checkbox `stroke-dashoffset` draw; Radio spring dot; Switch thumb slide | Instant/opacity `100ms`, crisp state |
| Disclosures (`.xtwork-collapse`, `CollapsiblePanel`, `.xtwork-spatial-collapse`) | Collapse wrapper + chevron | Symmetric `220ms` open & close (`--xtwork-ease-out`) | `grid-template-rows` / `--collapsible-panel-height` + opacity | Opacity `120ms` or instant height |
| Genuine low-frequency live AI results (`.xtwork-ai-reveal`) | Single `::after` pseudo-element | `560ms` wireframe sweep (`::after` only; `0px` root shift) | Fine `10px` monochrome dot-matrix + dashed wireframe `clip-path: inset(0 0 0 0 -> 0 0 0 100%)` | Subtle dashed hairline opacity fade (`380ms`), zero movement |
| High-frequency lists, virtualized timelines, file trees, polling rows | Rows and cells | `0ms` | Static (zero stagger, zero polling animation) | Static |

## Real live AI result reveal contract

`.xtwork-ai-reveal` applies a single-pseudo-element (`::after`), zero-extra-DOM, zero-JS-timer wireframe/dot-matrix reveal strictly to genuine low-frequency live AI arrivals while keeping text readable and buttons clickable from frame 0 (`pointer-events: none`):

- **Team AI reply draft (`XtworkTeamView.tsx`)**: triggers only on a genuinely new live SSE `team_draft` event whose stable `channelId:createdAt` ID differs from the last seen draft and is not an Undo restore; uses `key={liveDraftId ?? "draft-banner"}` only on the notification banner (never containing body text and never remounting the composer `<Textarea>`).
- **Skill extraction suggestion (`XtworkSkillSuggestionCard.tsx`)**: determined in one place inside `applySuggestion(next, { live })` by comparing against `currentSuggestionRef.current?.id`; initial mount passes `{ live: false }` so historical suggestions never replay, while live SSE / post-extraction new `pending` suggestions trigger once without remounting edited previews.
- **Leader inline work card completion (`LeaderInlineWorkCards.tsx`)**: triggers once when a mounted card transitions live from `active`/`waiting` into `done`; cards mounted already in `done` history never replay.
- **Streaming thinking state**: `XtworkTeamView` renders `.xtwork-shimmer-text` on `"正在思考回复"` (collapsing to calm static muted ink under `prefers-reduced-motion: reduce` and `forced-colors: active`). Frequent loading states use skeletons only, with zero fake progress bars.

## Domain improvements

### Model Channels, Appearance Materials, and Settings

- [XtworkModelChannelsSettings.tsx](../overlay/files/apps/web/src/components/settings/XtworkModelChannelsSettings.tsx) & `settingsLayout.tsx`:
  - Removed all four `900ms` `runWithMinDuration` waits; replaced single-ID busy state with independent per-channel immutable pending maps (`testingIds`, `quotaLoadingIds`) so concurrent A-B-A testing and quota queries stay isolated without re-enabling in-flight buttons.
  - Added a single `formRequestEpochRef` invalidated on open, close, save, and provider switch so stale `test`/`fetch-models` responses, errors, and `finally` blocks from an earlier draft cannot pollute a newly opened channel; `fetch-models` merges via functional `setDraft(current => ...)` to preserve concurrent renames and manual custom models.
  - Improved narrow-viewport (`360px` / `320px`) usability: balanced `SettingsSection` headings (`text-balance`), kept a single `<Switch>` per channel card for unique focus and ARIA semantics, packed card actions cleanly without orphan trailing buttons, replaced `transition-all` on quota bars with `transition-[width]`, and gave test/quota errors explicit alert styling.
- [XtworkVisualMaterialsSection.tsx](../overlay/files/apps/web/src/components/settings/XtworkVisualMaterialsSection.tsx): enabled four-way arrow + `Home`/`End` keyboard navigation (`orientation="both"`) on both bubble and floating-surface radio groups so stacked `360px` cards respond to `ArrowDown`/`ArrowUp` as well as `ArrowLeft`/`ArrowRight`.
- [RemoteImSettings.tsx](../overlay/files/apps/web/src/components/settings/RemoteImSettings.tsx), [remoteImHoloCard.css](../overlay/files/apps/web/src/components/settings/remoteImHoloCard.css), [XtworkMcpSettings.tsx](../overlay/files/apps/web/src/components/settings/XtworkMcpSettings.tsx), [XtworkSkillsSettings.tsx](../overlay/files/apps/web/src/components/settings/XtworkSkillsSettings.tsx), [XtworkVoiceSettingsPanel.tsx](../overlay/files/apps/web/src/components/settings/XtworkVoiceSettingsPanel.tsx), [ScheduledTaskGuardrailControls.tsx](../overlay/files/apps/web/src/components/settings/ScheduledTaskGuardrailControls.tsx): unified easing tokens and guarded all spinners with `motion-safe:animate-spin`.

### Team Channels, Feedback Board, Leader, Usage, and Chat

- [XtworkTeamView.tsx](../overlay/files/apps/web/src/components/team/XtworkTeamView.tsx) & [teamStyles.css](../overlay/files/apps/web/src/components/team/teamStyles.css):
  - Removed `runWithMinDuration(600ms)` from workspace refresh and gated `TeamLoadingSkeleton` strictly under `loading && !status` so arrived content and errors are never hidden behind a lingering skeleton.
  - Upgraded the workspace shell to a container-responsive layout (`@container` on the workspace root + `@[720px]:flex-row`): desktop preserves the `240px` left rail, while narrow viewports (`<720px`, e.g. `390×600`, `320×568`, `667×375`) switch to a compact scrollable channel bar with an expandable search/channels/create/profile panel (`min-h-0 overflow-hidden` + `@max-[720px]:max-h-[48%]`) and a full-width `min-h-0` chat `<section>` with internal message scrolling and a shrinkable scrollable composer so the Send button and navigation controls stay reachable even on short viewports with long drafts and attachments. Narrow overlay drawers (`<960px`) mark obscured background panes `inert`, move focus into the drawer, and restore focus to the trigger on close/Escape while restoring side-by-side interaction at `>=960px`.
  - Added `.xtwork-icon-swap` on `CopyableLine`, `.xtwork-shimmer-text` on thinking state, `.xtwork-ai-reveal` on live SSE `team_draft`, and `motion-safe:` on all spinners/skeletons.
- [XtworkFeedbackBoard.tsx](../overlay/files/apps/web/src/components/feedback/XtworkFeedbackBoard.tsx) & [feedbackStyles.css](../overlay/files/apps/web/src/components/feedback/feedbackStyles.css): removed `runWithMinDuration(600ms)`, gated `BoardLoadingSkeleton` under `loading && !board`, guarded all `animate-skeleton` blocks with `motion-safe:`, and prevented `.xtwork-feedback-press` double-scale on `<Button>`.
- [LeaderInlineWorkCards.tsx](../overlay/files/apps/web/src/components/leader/LeaderInlineWorkCards.tsx), [leaderSpatialTile.css](../overlay/files/apps/web/src/components/leader/leaderSpatialTile.css), [LeaderInstructionUpdateCard.tsx](../overlay/files/apps/web/src/components/leader/LeaderInstructionUpdateCard.tsx), and leader panels: aligned `.xtwork-spatial-collapse` to `--xtwork-dur-collapse` (`220ms`), added `:focus-visible` outlines and asymmetric press/release on spatial buttons, wired one-shot `.xtwork-ai-reveal` on live completion, and guarded all spinners with `motion-safe:animate-spin`.
- [XtworkZeroChannelBanner.tsx](../overlay/files/apps/web/src/components/chat/XtworkZeroChannelBanner.tsx), [XtworkNoProjectDirectoryBanner.tsx](../overlay/files/apps/web/src/components/chat/XtworkNoProjectDirectoryBanner.tsx), [XtworkSkillSuggestionCard.tsx](../overlay/files/apps/web/src/components/chat/XtworkSkillSuggestionCard.tsx), [UsageSummaryCards.tsx](../overlay/files/apps/web/src/components/usage/UsageSummaryCards.tsx): removed `runWithMinDuration(600ms)` from zero-channel refresh, added `.xtwork-error-shake` on invalid directory submit, wired `.xtwork-ai-reveal` on live skill suggestions, and added `max-[360px]:grid-cols-1` + animated cache-hit bar on usage cards.

### Calendar / Planning, Vault / Obsidian, and Plugin Iframes

- [PlanningNativeSyncControl.tsx](../overlay/files/apps/web/src/components/planning/PlanningNativeSyncControl.tsx): removed `runWithMinDuration(600ms)`, added `aria-busy`, and guarded spinners with `motion-safe:animate-spin`.
- [VaultView.tsx](../overlay/files/apps/web/src/components/vault/VaultView.tsx) & [vaultCm6Preview.ts](../overlay/files/apps/web/src/components/vault/vaultCm6Preview.ts): removed `runWithMinDuration(450ms)`, stopped `.cm-vault-image-skeleton` infinite animation under `prefers-reduced-motion: reduce`, gated CM6 `:hover` rules under `@media (hover: hover) and (pointer: fine)`, and added focus-visible/press polish on CM6 widget buttons.
- [todo.html](../plugins/todo/ui/todo.html): unified easing and hover/press asymmetry tokens, gated all `:hover` rules with `@media (hover: hover) and (pointer: fine)`, surfaced `.day-hdr-actions` and `.entry-hover-actions` on `@media (hover: none)`, fixed `button:disabled` cursor (`not-allowed` vs. `aria-busy="true"` `progress`), replaced harsh `0.01ms` reduced-motion cuts with `120ms` color/opacity fades, and preserved existing Edit + `Escape` focus restoration.
- [calendar.html](../plugins/calendar/ui/calendar.html): added unified motion tokens, hover media gating, `prefers-reduced-motion` support, smooth `#editor` entrance, dirty-form-safe `Escape` dismissal (only closing unmodified forms while preserving unsaved edits), focus restoration to the opener trigger button on Cancel/`Escape`/post-save (after buttons re-enable), and non-disruptive search loading with `pendingRefresh` re-querying the latest input when busy.
- [obsidian.html](../plugins/obsidian/ui/obsidian.html): added unified motion tokens, hover media gating, and `prefers-reduced-motion` support; decoupled `loadingPath` from `selectedPath` with `readSeq`, `currentVaultPath`, and a single `pendingRefreshMode` (`null | "notes" | "vault"`, external vault refresh taking priority) so `aria-current` and active highlight only advance when `read` succeeds, stale/cross-vault/filtered-out reads are cancelled and cleared immediately without leaving stuck `aria-busy`/`data-loading`, vault-switch `list` failures clear stale entries without showing a misleading empty state, and in-place state updates avoid losing keyboard focus to `document.body`.

## Unified overlay scrollbars and smart navigation

Xiaotong Work v2 replaces browser-styled WebKit scrollbars and Base UI scrollbar chrome with one shared native-scroll overlay foundation (`overlay/files/apps/web/src/components/xtwork/xtworkScrollbars.css`, `xtworkScrollbarsCore.mjs`, `xtworkScrollbars.ts`, `xtworkScrollSmartHelpers.ts`) wired into the main app (`overlay/patches/088-xtwork-scrollbars-foundation.patch`, `overlay/patches/089-xtwork-scrollbars-smart-nav.patch`) and injected from the same single source into the three bundled plugin iframes (`todo`, `calendar`, `obsidian`) via `PluginViewFrame.tsx` (`withBundledPluginScrollbars`) while keeping strict sandbox/CSP and standalone native fallback.

- **Zero layout shift and native input preservation**: Native scrollbars are hidden only on managed elements (`[data-xtwork-scroll="managed"]`), global `::-webkit-scrollbar` and fixed `.scrollbar-gutter-*` reservations are removed, and the overlay host remains `pointer-events: none` so native wheel inertia, text selection, and edge-aligned interactive controls (`right: 4px`) are never swallowed. Menus and select lists reserve a trailing ~10px lane (`data-xtwork-scroll-lane="menu"`) when overflowing vertically.
- **Shadow-DOM isolated platform mode probe**: `measureScrollbarMode` measures `offsetWidth - clientWidth` on an `overflow: scroll` probe isolated inside a ShadowRoot and re-measures on `resize`/`focus`. `classic` mode keeps thumbs visible at rest (30% ink -> 40% active), while `overlay` mode hides at rest and fades out over `200ms` after `800ms` of inactivity.
- **Geometry, smoothing, and idle stop**: Inset `3px` from edges/ends; `4px` thumb (`40%` ink active) expanding over `150ms` to `8px` (`50%` ink) with an `8px` `6%` track on `16px` hover proximity, `60%` while dragging; thumb length clamps to `[32px, 40%]` with non-negative travel on short tracks and exponential smoothing `1 - exp(-14 * dt)` while thumb position syncs instantaneously. Proportional dragging, `90%` `260ms` track page-scroll, single per-document rAF READ->WRITE batch + shared `ResizeObserver`, and full stop when idle.
- **Sticky horizontal bars for tall+wide content**: Tall horizontally overflowing tables (`MarkdownTable`, settings/usage/file preview tables, CM6 wide tables) pin their horizontal bar `bottom: 2px` inside the unobstructed vertical clip viewport (respecting `MessagesTimeline`'s `data-xtwork-bottom-inset` above the composer) using an opaque light-gray thumb with a `2px` surface-color ring, unpinning automatically when the bottom enters view.
- **In-page search ticks, landmarks, and grouped drag pills**:
  - Main chat (`useThreadFind` + `MessagesTimeline` + `useThreadFindNavigation`, fixing horizontal scroll-into-view for wide tables) and Vault (`VaultLiveMarkdownEditor`) render `12×4px` (`16px` hover, `5px` tolerance) search ticks with `30`/`44`-char word-boundary preview cards (`~330px` wide, `16px` padding, `18px` radius, `44px` from edge) and `420ms` jump to `35%` synced with the find bar.
  - Structured long views (virtualized chat turns via `LegendList` metrics, Vault/Markdown file preview/Obsidian headings, Team messages) reveal `8×3px` landmarks at `14px` from the edge on hover/drag (`22%`/`55%` at the `30%` reading line, `180ms` stagger, `6 + 20 * max(0, 1 - d/100)^1.6` proximity magnification) jumping to `24px` from the top.
  - Grouped lists (Sidebar, virtualized Command Palette & Model Picker, Terminal groups, Feedback list, Team channels, Todo plugin) sample the active group at the rendered thumb center (passing `sampleContentY` to virtualizers) and show a `15px` semibold `9×14px` dark pill fading out over `140ms`.
- **Accessibility, touch, and isolation**: Overlay chrome is `aria-hidden="true"` and non-focusable while preserving native scroll focus; `prefers-reduced-motion: reduce` switches instantaneously; `forced-colors: active` and `@media (hover: none) and (pointer: coarse)` restore native scrollbars and hide hover cards; `<select>`, `<iframe>`, Ghostty terminal buffers, and `DocumentPages` remain isolated.

- **Full-thread search ticks & lazy hover snippets (`089-xtwork-scrollbars-smart-nav.patch`, `xtworkScrollSmartHelpers.ts`, `xtworkScrollbarsCore.mjs`)**: `OrchestrationV2SearchThreadResult` retains the bounded 17-entry circular `navigation` window while adding lightweight ordered `documentCount` and `matchEntries` (`entryId`, `runId`, `startIndex`, `count`, `documentIndex`). `buildTimelineSearchTicks` renders monotonically ordered ticks across all reachable matches (including >17 messages, multiple occurrences inside multi-line messages, and unloaded earlier history mapped proportionally without piling on row 0), routes tick clicks by exact global `matchIndex = startIndex + occurrence`, and computes hover preview snippets lazily on hover with per-tick caching instead of scanning message bodies every frame.

## Visual snapshots

![Remote IM holographic cards in light mode](screenshots/ui-materials/remote-im-light.png)

![Remote IM holographic cards in dark mode](screenshots/ui-materials/remote-im-dark.png)

![Remote IM holographic card flipped to QR view in dark mode](screenshots/ui-materials/remote-im-dark-flipped.png)

![Appearance visual materials selector in light mode](screenshots/ui-materials/appearance-materials-light.png)

![Appearance visual materials selector in dark mode](screenshots/ui-materials/appearance-materials-dark.png)

## Verification

- Shared utility and visual material tests: [xtworkHelpers.test.ts](../overlay/files/apps/web/src/components/xtwork/xtworkHelpers.test.ts), [xtworkVisualMaterials.test.ts](../overlay/files/apps/web/src/components/xtwork/xtworkVisualMaterials.test.ts).
- Integrated Chromium browser suites across Base UI (`dialog`, `tooltip`, `toast`), `chat/`, `feedback/`, `leader/`, `planning/`, `plugins/`, `settings/` (including per-channel concurrency & stale-form isolation in [XtworkModelChannelsSettings.browser.test.tsx](../overlay/files/apps/web/src/components/settings/XtworkModelChannelsSettings.browser.test.tsx)), `team/`, and `vault/`.
- Full repository checks via `node scripts/prepare.mjs`, `node scripts/check-all.mjs` (docs, repo invariants, scripts, Kubai icons, Go `plugin-host` race tests, Go `shell` tests, runtime tests), `node scripts/check-repo-invariants.mjs --diff HEAD`, web/server typecheck, production build, and interactive Cra verification across desktop/narrow viewports, light/dark themes, keyboard navigation, and `prefers-reduced-motion: reduce`.
