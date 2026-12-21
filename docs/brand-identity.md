# Brand identity and built-in agent icons

## Two sizes, one character

小瞳 Work uses **L2** for the app and Dock. The warm white background reaches all four edges of the 1024 × 1024 canvas with 0 px of transparent padding. Leave the corner mask to macOS so the system does not add a second rim around an inset icon.

The white speech bubble has a 16-unit charcoal outline and a tail pointing toward the red head peeking up from the bottom. The ink-black `Work!` is an inline path outlined from `AlloVar-Bold-ROND100`. The SVG needs no installed fonts, text layout, or filters.

At 16 px, the **R3 × Palette B** badge keeps the headphones, round eye and wink. The full head fills a 24 × 24 viewBox without the bubble. The browser uses the light variant on a transparent background. The built-in 小瞳 Agent adapts to the active theme.

## Palette

| Color | Use |
| --- | --- |
| `#A4232E` | 科学城红, the reference red for the palette |
| `#DF2036` | Main red for L2, static marks, the light-theme Agent and its usage chart |
| `#FA4858` | Agent head on dark surfaces |
| `#FFFFFF` | Speech bubble and eyes in both themes |
| `#F4F3EE` | Full-bleed L2 background |
| `#363536` | Charcoal bubble outline |
| `#111111` | Ink-black `Work!` lettering |

## Asset inventory

| File | Size and format | Use |
| --- | --- | --- |
| [app.svg](../overlay/brand/icons/app.svg) | 1024 × 1024 SVG | L2 master for all four launcher PNGs |
| [app.png](../overlay/brand/icons/app.png) | 1024 × 1024 RGBA PNG | Desktop and Dock |
| [icon-512x512.png](../overlay/brand/icons/icon-512x512.png) | 512 × 512 RGBA PNG | Large web manifest icon |
| [icon-192x192.png](../overlay/brand/icons/icon-192x192.png) | 192 × 192 RGBA PNG | Standard web manifest icon |
| [apple-touch-icon.png](../overlay/brand/icons/apple-touch-icon.png) | 180 × 180 opaque RGB PNG | Apple touch icon |
| [mark.svg](../overlay/brand/icons/mark.svg) | 1024 × 1024 SVG | R3 master for favicons |
| [favicon-32x32.png](../overlay/brand/icons/favicon-32x32.png) | 32 × 32 RGBA PNG | Browser and classic wordmark |
| [favicon-16x16.png](../overlay/brand/icons/favicon-16x16.png) | 16 × 16 RGBA PNG | Compact browser tab |
| [favicon.ico](../overlay/brand/icons/favicon.ico) | 16, 24 and 32 px ICO | Multi-resolution fallback |
| [agent-mark.svg](../overlay/brand/icons/agent-mark.svg) | 24 × 24 SVG | Light-theme reference for the Agent |

[scripts/build-desktop.mjs](../scripts/build-desktop.mjs) copies `app.png` to `resources/icon.png`. [scripts/prepare.mjs](../scripts/prepare.mjs) copies the six web assets to `apps/web/public/`. Both scripts use the committed rasters as supplied. When changing a master, render each target size from its SVG and keep all launcher pixels opaque.

## Built-in Agent

[Patch 050](../overlay/patches/050-debrand-pi-to-xiaotong.patch) sets `piClient.icon` in `packages/provider-pi/src/client.ts`. The first filled path joins the head and earcups. The second draws both eyes in white. Each subpath is closed. The existing `ProviderPackageIcon` reads the light and dark fills directly. The patch also sets the Agent color in `usageProviders.ts`.

The classic [wordmark](../overlay/files/apps/web/src/components/xtwork/XtworkBrandWordmark.tsx) loads the 32 px favicon. Selectable Trazo stickers and [model channel provider icons](./model-channel-provider-icons.md) have separate artwork.

## Visual verification

The top row previews the committed PNGs. The bottom row shows the provider paths at the indicated CSS pixel sizes.

![L2, favicons and the light-theme Agent](./screenshots/brand-identity/brand-assets-light.png)

![L2, favicons and the dark-theme Agent](./screenshots/brand-identity/brand-assets-dark.png)

## Checks

- `node scripts/prepare.mjs`
- `node scripts/check-all.mjs`
- `node scripts/check-docs.mjs`
- `node scripts/check-repo-invariants.mjs --diff origin/main`
- `git diff --check`
