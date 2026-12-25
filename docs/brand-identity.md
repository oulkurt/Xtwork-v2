# Brand identity and built-in agent icons

## Two sizes, one character

小瞳 Work uses **L2** for the app and Dock. The warm white background reaches all four edges of the 1024 × 1024 master. Each desktop target applies its own frame once.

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
| [app.png](../overlay/brand/icons/app.png) | 1024 × 1024 opaque RGBA PNG | Full-bleed reference |
| [icon-512x512.png](../overlay/brand/icons/icon-512x512.png) | 512 × 512 RGBA PNG | Large web manifest icon |
| [icon-192x192.png](../overlay/brand/icons/icon-192x192.png) | 192 × 192 RGBA PNG | Standard web manifest icon |
| [apple-touch-icon.png](../overlay/brand/icons/apple-touch-icon.png) | 180 × 180 opaque RGB PNG | Apple touch icon |
| [mark.svg](../overlay/brand/icons/mark.svg) | 1024 × 1024 SVG | R3 master for favicons |
| [favicon-32x32.png](../overlay/brand/icons/favicon-32x32.png) | 32 × 32 RGBA PNG | Browser and classic wordmark |
| [favicon-16x16.png](../overlay/brand/icons/favicon-16x16.png) | 16 × 16 RGBA PNG | Compact browser tab |
| [favicon.ico](../overlay/brand/icons/favicon.ico) | 16, 24 and 32 px ICO | Multi-resolution fallback |
| [agent-mark.svg](../overlay/brand/icons/agent-mark.svg) | 24 × 24 SVG | Light-theme reference for the Agent |

## Platform icons

| Target | Source and frame | Packaged result |
| --- | --- | --- |
| macOS 26 / 27 | [AppIcon.icon](../overlay/brand/icons/AppIcon.icon/icon.json) layers the warm fill, [head](../overlay/brand/icons/AppIcon.icon/Assets/Head.svg) and [bubble with lettering](../overlay/brand/icons/AppIcon.icon/Assets/Bubble.svg). The head uses glass highlights. The bubble keeps its single charcoal outline. | [Assets.car](../overlay/brand/icons/Assets.car) with `CFBundleIconName` set to `AppIcon`. The system renders Default, Dark, Tinted and Clear appearances. |
| macOS 13.5–15 and DMG | [app-macos.png](../overlay/brand/icons/app-macos.png) is Apple's 1024 px RGBA render. The 824 px continuous-corner plate is centered with a 100 px margin for the soft shadow. | mygo writes `AppIcon.icns`, sets `CFBundleIconFile` and copies the same file to `.VolumeIcon.icns` on the disk image. |
| Windows 10 / 11 | [app-windows.svg](../overlay/brand/icons/app-windows.svg) → [app-windows.png](../overlay/brand/icons/app-windows.png). The 1024 px RGBA canvas holds an 896 px plate with a 64 px inset, 168 px corner radius, 12 px inner stroke and contact shadow. | mygo embeds 16, 24, 32, 48, 64, 128 and 256 px images in the executable's `.rsrc` for the taskbar and Start menu. NSIS uses the same sizes in `installer.ico` for installation and removal. |
| Linux | Same rounded PNG as Windows | Standalone desktop icon |
| Web / PWA and iOS | Opaque, full-bleed L2 at 192, 512 and 180 px | Manifest icons use `purpose: any`. Apple Touch uses the 180 px PNG. Favicons keep the separate R3 badge. |

[scripts/build-desktop.mjs](../scripts/build-desktop.mjs) selects `resources/icon.png` by target OS. On macOS it also stages `resources/Assets.car` and passes that path as `macos.icon`. The ordinary resource scan excludes `Assets.car` because mygo reserves that name in `Contents/Resources`. Commit the compiled catalog and both desktop PNGs so CI can package them without Icon Composer. [scripts/prepare.mjs](../scripts/prepare.mjs) copies only the six web assets to `apps/web/public/`.

The Windows plate dimensions are L2 design choices. The seven sizes cover [Microsoft's recommended minimum set](https://learn.microsoft.com/en-us/windows/apps/design/style/iconography/app-icon-construction). See also [Apple's Icon Composer guide](https://developer.apple.com/documentation/xcode/creating-your-app-icon-using-icon-composer) and the [Web App Manifest icon rules](https://www.w3.org/TR/appmanifest/#icon-masks).

## Rebuild desktop assets

Keep the paths from `app.svg` intact when refreshing the two Apple layers and the inner Windows group. Run from the repository root with Xcode 26.1.1. The `all` option includes the full 1024 px image in the standalone ICNS. Without it, the largest standalone image can be 256 px.

```sh
export DEVELOPER_DIR=/Applications/Xcode-26.1.1.app/Contents/Developer
icons=overlay/brand/icons
out=$(mktemp -d)
"$DEVELOPER_DIR/usr/bin/actool" "$icons/AppIcon.icon" \
  --compile "$out" --output-format human-readable-text \
  --platform macosx --target-device mac --minimum-deployment-target 13.5 \
  --standalone-icon-behavior all --app-icon AppIcon \
  --output-partial-info-plist "$out/partial.plist"
xcrun assetutil --info "$out/Assets.car" | grep AppIcon
iconutil -c iconset "$out/AppIcon.icns" -o "$out/AppIcon.iconset"
cp "$out/AppIcon.iconset/icon_512x512@2x.png" "$icons/app-macos.png"
cp "$out/Assets.car" "$icons/Assets.car"
```

Render the Windows SVG at its native size with a temporary copy of resvg.

```sh
out=$(mktemp -d)
npm install --prefix "$out" --no-audit --no-fund @resvg/resvg-js@2.6.2
NODE_PATH="$out/node_modules" node --input-type=commonjs <<'JS'
const fs = require("node:fs")
const { Resvg } = require("@resvg/resvg-js")
const base = "overlay/brand/icons/app-windows"
const svg = fs.readFileSync(base + ".svg")
fs.writeFileSync(base + ".png", new Resvg(svg).render().asPng())
JS
```

## Built-in Agent

[Patch 050](../overlay/patches/050-debrand-pi-to-xiaotong.patch) sets `piClient.icon` in `packages/provider-pi/src/client.ts`. The first filled path joins the head and earcups. The second draws both eyes in white. Each subpath is closed. The existing `ProviderPackageIcon` reads the light and dark fills directly. The patch also sets the Agent color in `usageProviders.ts`.

The classic [wordmark](../overlay/files/apps/web/src/components/xtwork/XtworkBrandWordmark.tsx) loads the 32 px favicon. Selectable Trazo stickers (41 curated non-IP entries in [curatedStickers.mjs](../brand-assets-kit/src/curatedStickers.mjs), including `exclamation-mark` in the `sparks` group which is also reused beside Navigator avatars on unseen task completion without altering existing user sticker selections) and [model channel provider icons](./model-channel-provider-icons.md) have separate artwork.

## Worktree Branch Prefix

[Patch 096](../overlay/patches/096-worktree-branch-prefix-xiaotong.patch) updates the default worktree branch prefix from `t3` to `xiaotong` (`ServerSettings.branchNamePrefix` in `packages/contracts/src/settings.ts`, `WORKTREE_BRANCH_PREFIX` in `packages/shared/src/git.ts`, and settings examples/translations in `BranchNamingSettings.tsx` and all 10 web locale catalogs) while keeping the `/` (and flat `-` collision) separator convention. Because `serverSettings.ts` persists sparse overrides via `stripDefaultServerSettings`, existing configs that never customized `branchNamePrefix` upgrade automatically to `xiaotong`, while explicit overrides (empty `""`, custom prefixes, and explicit `t3` entries) and all existing git branches/worktrees remain untouched (`isTemporaryWorktreeBranch` and `paletteSearch.ts` continue to recognize legacy `t3/` and `t3-<hex>` refs).

## Frontend Brand Hygiene & Upstream Prompt Removal

[Patch 106](../overlay/patches/106-remove-github-star-prompt.patch) disables the upstream GitHub star prompt and removes remaining user-visible `pingdotgg/t3code` links from the web frontend:

- **GitHub star prompt disabled**: `apps/web/src/components/chat/useComposerSend.ts` no longer calls `recordPromptSent`, and `apps/web/src/components/GitHubStarPrompt.tsx` is reduced to a side-effect-free `recordPromptSent` no-op with all toast popups, `t3code:github-star-prompt:*` `localStorage` counters, `starRepository` / `checkStarred` commands, confetti imports, and upstream repository strings removed. Dead star-prompt translation entries (`88b4d905…`, `a3b65ac8…`, `eaaab38a…`, `a76da92c…`, `7ffe3705…`, `4c58cf06…`) are removed from all 10 locale catalogs in `apps/web/src/i18n/translations/*.json`, while neutral `Open GitHub` (`627b9319f42ac2d5`) is preserved.
- **Frontend upstream links cleaned**:
  - `apps/web/src/components/settings/MultipleAccountsNote.tsx` removes the external link to the upstream FAQ and retains the concise local note; all 10 locale catalogs replace deprecated `73da41e93823fd71` with `c8e31a8541a1cb9c`, which `buildBrandedMessageKeys` remaps to `a78edd733629b7b6` during prepare.
  - `apps/web/src/components/desktopUpdate.logic.ts` updates `DEFAULT_DESKTOP_RELEASE_REPOSITORY` from `pingdotgg/t3code` to `oulkurt/xiaotong-work-releases` so release note and release history links never fall back to the upstream repository.
  - `packages/contracts/src/environmentHttp.ts` points `t3ConnectTroubleshootingUrl` to `https://github.com/oulkurt/Xtwork-v2-feedback/issues` (without dead `#<section>` anchors) so connection diagnostics and environment reachability "More info" links never expose the upstream repository.
- **Packaging regression guard**: `assertNoLeakedClientStaticBrand` in [scripts/brandCatalog.mjs](../scripts/brandCatalog.mjs) (invoked by both `precompressStaticClient` in [scripts/desktop-packaging.mjs](../scripts/desktop-packaging.mjs) and `assertNoLeakedUserVisibleBrand` for the `client/` subdirectory only) blocks star-prompt strings (`Enjoying 小瞳 Work?`, `Give us a star on GitHub`, `喜欢 小瞳 Work 吗？`, `t3code:github-star-prompt:`) and `pingdotgg/t3code` from re-entering packaged frontend static assets while skipping sourcemaps and third-party license manifests (`third-party-licenses.json`, `LICENSE*`, `OpenSourceLicenses*`) and avoiding false positives on server-side dependencies.

## Visual verification

The first row compares a catalog render, the mygo ICNS fallback and the full-bleed master. Icon Composer supplied the six appearance previews. The taskbar simulations use PNGs extracted from the mygo ICO at 1:1 scale. Open the image at 100% to judge the small sizes. At 16 px the red head and wink carry the identity.

![Desktop icons, Apple appearances and Windows taskbar sizes on light and dark surfaces](./screenshots/brand-identity/brand-desktop-platforms.png)

### Web and Agent

The top row previews the committed PNGs. The bottom row shows the provider paths at the indicated CSS pixel sizes.

![L2, favicons and the light-theme Agent](./screenshots/brand-identity/brand-assets-light.png)

![L2, favicons and the dark-theme Agent](./screenshots/brand-identity/brand-assets-dark.png)

## Checks

- `node scripts/prepare.mjs`
- `node scripts/check-all.mjs`
- `node scripts/check-docs.mjs`
- `node scripts/check-repo-invariants.mjs --diff origin/main`
- `git diff --check`
