# Brand identity and built-in agent icons

## Overview

小瞳 Work (`xtwork-v2`) uses a three-tier icon system built on the 小瞳 silhouette. The mark pairs a floating over-ear headphone arch and thick rounded earcups with an outward-flaring bob-hair head, a tilted forehead hair-clip, and pure white `| <` eyes.

1. Desktop and launcher icons (`app.png`, `icon-512x512.png`, `icon-192x192.png`, and `apple-touch-icon.png`) place a floating `Work!` speech pill above the 小瞳 character inside a white Liquid Glass squircle.
2. Small UI and browser icons (`favicon-32x32.png`, `favicon-16x16.png`, and `favicon.ico`) drop the `Work!` pill so 16px sidebar wordmarks and browser tabs stay legible.
3. The built-in 小瞳 Agent provider glyph (`packages/provider-pi/src/client.ts`) renders the same headphone-halo and bob-hair geometry as a two-path `24x24` monochrome vector mark.

## Palette

- `#FFFFFF`: White Liquid Glass squircle base, `Work!` pill fill, forehead hair-clip, and `| <` eyes.
- `#60A8F0`: Sky-blue character body and `小瞳 Agent` usage chart color.
- `#78C0FF`: Directional inner Liquid Glass bevel highlight on both the headphone arch and the bob-hair head.
- `#303030`: Charcoal `ui-rounded` text for `Work!` inside the speech pill.
- `#909090`: Outer Liquid Glass squircle hairline and bottom refraction edge.

## Asset inventory

All icon files live in [overlay/brand/icons/](../overlay/brand/icons/). [scripts/prepare.mjs](../scripts/prepare.mjs) copies the web icons into `apps/web/public/`, and [scripts/build-desktop.mjs](../scripts/build-desktop.mjs) copies `app.png` into `resources/icon.png`.

| File | Dimensions and format | Variant | Usage |
| --- | --- | --- | --- |
| [app.svg](../overlay/brand/icons/app.svg) | `1024x1024` SVG | `Work!` pill Liquid Glass | Desktop app icon vector source |
| [app.png](../overlay/brand/icons/app.png) | `1024x1024` RGBA PNG | `824x824` macOS squircle with `Work!` pill | macOS `.app` and Dock icon |
| [icon-512x512.png](../overlay/brand/icons/icon-512x512.png) | `512x512` RGBA PNG | `Work!` pill Liquid Glass | Web manifest large icon |
| [icon-192x192.png](../overlay/brand/icons/icon-192x192.png) | `192x192` RGBA PNG | `Work!` pill Liquid Glass | Web manifest standard icon |
| [apple-touch-icon.png](../overlay/brand/icons/apple-touch-icon.png) | `180x180` opaque PNG | Full-bleed `Work!` pill Liquid Glass | Apple touch icon without transparent corners |
| [mark.svg](../overlay/brand/icons/mark.svg) | `1024x1024` SVG | Pure graphic Liquid Glass | Standalone full-silhouette color mark |
| [favicon-32x32.png](../overlay/brand/icons/favicon-32x32.png) | `32x32` RGBA PNG | Pure graphic Liquid Glass | Browser favicon, sidebar wordmark, and standalone page header |
| [favicon-16x16.png](../overlay/brand/icons/favicon-16x16.png) | `16x16` RGBA PNG | Pure graphic Liquid Glass | Compact browser favicon |
| [favicon.ico](../overlay/brand/icons/favicon.ico) | `16`, `32`, and `48` ICO | Pure graphic Liquid Glass | Multi-resolution favicon fallback |
| [agent-mark.svg](../overlay/brand/icons/agent-mark.svg) | `24x24` SVG | Monochrome two-path glyph | Canonical vector matching `packages/provider-pi/src/client.ts` |

## Built-in agent patch wiring

[050-debrand-pi-to-xiaotong.patch](../overlay/patches/050-debrand-pi-to-xiaotong.patch) applies two brand changes to the upstream Pi provider package:

- `packages/provider-pi/src/client.ts` sets `piClient.icon` to the two-path `24x24` 小瞳 silhouette (`fill: { light: "#0F0F0F", dark: "#F5F5F5" }`). The first path draws the bob-hair head with `fillRule: "evenodd"` cutouts for the hair-clip and `| <` eyes, and the second path draws the floating headphone arch.
- `apps/web/src/components/usage/usageProviders.ts` updates the `pi` (`小瞳 Agent`) accent color from `#4d9f8a` to `#60A8F0`.

Third-party model vendor icons are documented in [model-channel-provider-icons.md](./model-channel-provider-icons.md).

## Visual verification

![Brand assets in light mode](./screenshots/brand-identity/brand-assets-light.png)

![Brand assets in dark mode](./screenshots/brand-identity/brand-assets-dark.png)

## Checks

Run these commands after changing brand icons or `050-debrand-pi-to-xiaotong.patch`:

- `node scripts/prepare.mjs`
- `node scripts/check-all.mjs --diff HEAD`
- `node scripts/check-repo-invariants.mjs --diff HEAD`
