# 小瞳 Work v2

```sh
node scripts/check-all.mjs
node scripts/build-server.mjs
node scripts/build-desktop.mjs --skip-dmg
open '.build/desktop-dist/darwin-arm64/小瞳 Work v2.app'
```

Set `XTWORK_DATA_DIR` for isolated profiles and `XTWORK_DEV_FALLBACK=1` for local Magpie routing.
