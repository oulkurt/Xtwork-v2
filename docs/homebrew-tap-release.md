# 小瞳 Work v2 自有 Homebrew Tap 发布与验证指南

本文档定义小瞳 Work v2（`xtwork_v2`）通过自有 Homebrew Tap（`oulkurt/homebrew-tap`）分发 macOS 安装包的最小可重复产出流程、双模式安全边界与公开安装更新命令。

> 规范参考仅以 Homebrew 官方文档（[Tap Trust](https://docs.brew.sh/Tap-Trust)、[Cask Cookbook](https://docs.brew.sh/Cask-Cookbook)）与 [GitHub Releases 官方文档](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases) 为准。本仓脚本只做本地校验与隔离目录产出，不创建远端仓库、不推送、不修改用户既有 Homebrew/Taps、不改 `.app`、不绕过系统安全检查。

## 1. 事实来源与 Tap 约定

所有版本、应用名、包名与下载地址统一取自 [overlay/brand/brand.json](../overlay/brand/brand.json)，签名与包内容校验复用 [scripts/release-verification.mjs](../scripts/release-verification.mjs)：

| 项目 | 约定值 |
| --- | --- |
| Tap GitHub 仓库 | `oulkurt/homebrew-tap`（Homebrew 简称 `oulkurt/tap`） |
| Cask 文件路径 | `Casks/xtwork.rb`（Token：`xtwork`） |
| 下载源仓库与 Tag | `oulkurt/xiaotong-work-releases` / `v0.2.0`（发布时保持 `make_latest: false`） |
| macOS 安装包文件名 | `xtwork-v2-0.2.0-arm64.dmg` |
| DMG 内真实应用名 | `小瞳 Work v2.app`（与最终 DMG 挂载核对） |
| 硬件与系统要求 | Apple Silicon（`depends_on arch: :arm64`）、macOS 13.5+（`depends_on macos: :ventura` + `caveats` 明确标注 `13.5`） |
| 校验与安全红线 | 强制绑定真实 DMG SHA-256；禁止 `sha256 :no_check`、禁止关闭 Gatekeeper 或移除隔离属性、禁止 `zap` 删除用户资料目录 `~/Library/Application Support/Xtwork-v2`、禁止包含自动退出进程或删除旧版客户端的钩子 |

## 2. 两条显式区分的分发路径

`scripts/homebrew-cask.mjs` 默认采用严格受信签名路径，绝不将未公证包伪装为已公证正式包：

1. **默认受信正式发布路径（`--mode release`，默认）**：
   - 适用于已具备 Apple Developer ID 签名与 Apple 公证/装订（Notarization + Stapling）的正式分发。
   - 强制校验 DMG 文件名/格式/SHA-256、挂载核对唯一 `小瞳 Work v2.app`、内置 `brand.json` 正式身份、无隔离体验 `LSEnvironment`、`arm64` 架构、`minos <= 13.5`、`codesign --verify --deep --strict`、Developer ID Team ID、`xcrun stapler validate` 与 `spctl --assess`；提供 `--release-manifest` 时同步复用 `validateMacosReleaseProof` 核验。
2. **本次 `v0.2.0` 明确授权的手动未公证公开分发路径（`--mode manual-unsigned --allow-unnotarized-release`）**：
   - 仅在维护者明确批准采用旧版同类本机 ad-hoc、未公证手动公开分发时显式启用（缺少 `--allow-unnotarized-release` 直接拒绝）。
   - **依然强制通过**：正式版本 `0.2.0`（非 Alpha）、准确文件名 `xtwork-v2-0.2.0-arm64.dmg`、真实 SHA-256、唯一正式 `小瞳 Work v2.app`、包内 `brand.json` 与 `Info.plist` 身份核对、拒绝含 `LSEnvironment` 的独立首次体验 `.app`、`arm64` 架构、`minos <= 13.5` 与本地 `codesign --verify --deep --strict` 严格验签。
   - **如实披露局限**：生成的 `homebrew-manifest.json` 明确记录 `developerIdSigned: false`、`notarized: false`、`gatekeeperSpctlAccepted: false`；`Casks/xtwork.rb` 的 `caveats` 用简明中文如实注明本机签名、未经 Apple 公证与 macOS 13.5 最低系统要求，不附带任何提权或绕过安全机制的钩子。

## 3. 最终验收后生成 Tap Cask

在最终待发布 DMG 通过本仓验收后，将产物生成到全新空目录（脚本强制要求 `--out-dir` 不存在或为空，防止误覆盖）：

### 3.1 受信 Developer ID + 公证正式版（默认路径）

```bash
node scripts/homebrew-cask.mjs \
  --mode release \
  --dmg /path/to/verified/xtwork-v2-0.2.0-arm64.dmg \
  --release-manifest /path/to/verified/release-manifest.json \
  --out-dir ".build/homebrew-stage/v0.2.0-release-$(date +%Y%m%d-%H%M%S)"
```

### 3.2 本次 `v0.2.0` 授权的本机签名手动分发路径

```bash
node scripts/homebrew-cask.mjs \
  --mode manual-unsigned \
  --allow-unnotarized-release \
  --dmg /path/to/verified/xtwork-v2-0.2.0-arm64.dmg \
  --out-dir ".build/homebrew-stage/v0.2.0-manual-$(date +%Y%m%d-%H%M%S)"
```

脚本会校验 DMG 与内置 `.app`、执行 `ruby -c` 语法检查，并在输出目录写入：

- `Casks/xtwork.rb`：可直接放入 `oulkurt/homebrew-tap` 仓库根目录对应路径的 Cask 文件。
- `homebrew-manifest.json`：记录模式、真实 SHA-256、签名/公证真实状态与安装命令。

### 3.3 发布到 `oulkurt/homebrew-tap` 的顺序

1. 先确认 `xtwork-v2-0.2.0-arm64.dmg` 已上传至 `oulkurt/xiaotong-work-releases` 的 `v0.2.0` Release（保持 `make_latest: false`），且线上文件 SHA-256 与 `Casks/xtwork.rb` 中 `sha256` 完全一致。
2. 将验收生成的 `Casks/xtwork.rb` 复制到 `oulkurt/homebrew-tap` 仓库的 `Casks/xtwork.rb` 并提交推送。
3. 在具备公网访问的 Apple Silicon Mac 上用真实 `brew` 验证下载与安装。

## 4. 公开安装、更新与卸载命令

依据 Homebrew [Tap Trust](https://docs.brew.sh/Tap-Trust) 机制，推荐用户直接通过完整限定名安装单个 Cask（无需先全局信任整个第三方 Tap）：

```bash
# 首次安装
brew install --cask oulkurt/tap/xtwork

# 后续版本更新
brew upgrade --cask oulkurt/tap/xtwork

# 仅卸载应用本体（保留用户本机资料与旧版客户端）
brew uninstall --cask xtwork
```

- 与旧版小瞳 Work（`com.sci-it.xiaotong-work` / `~/.xiaotong-work`）完全隔离，不覆盖旧版应用与数据。
- 若后续为正式版补齐 Apple Developer ID 签名与公证，只需重新执行默认 `--mode release` 生成新版 `Casks/xtwork.rb` 并更新 `oulkurt/homebrew-tap`，用户即可通过上述同一 `brew upgrade` 命令平滑升级。

## 5. 本地验证范围与边界限制

- **已可在本地离线验证**：
  - 单元测试（`scripts/homebrew-cask.test.mjs`，已接入 `scripts/check-all.mjs`）：覆盖 Ruby 模板安全约束、无 `no_check` / 无 `zap` / 无绕过钩子、双路径显式隔离、错误文件名/版本/包内应用名拦截与 `ruby -c` 语法校验。
  - 使用现有同仓正式身份 `xtwork-v2-0.2.0-arm64.dmg` 的本地隔离实测：默认 `--mode release` 因未签名/未公证按预期安全拒绝；`--mode manual-unsigned --allow-unnotarized-release` 通过身份、`codesign --verify --deep --strict`、`minos <= 13.5` 与 `arm64` 检查生成 `Casks/xtwork.rb`；并通过独立临时目录内的真实 `brew` 工具复核 Cask DSL 解析、离线 `Cask::Audit` 以及本地 DMG SHA-256 校验与 `小瞳 Work v2.app` 解包安装到临时 `appdir`（全程不修改用户既有 Homebrew/Taps 与 `/Applications`）。
- **尚需发布后在远端完成的验证**：
  - 本次未创建 `oulkurt/homebrew-tap`、未上传 `v0.2.0` GitHub Release，因此线上 HTTPS 下载、`brew install --cask oulkurt/tap/xtwork` 端到端联网安装及 `brew upgrade` 需在远端仓库与 Release 就绪后实测。
  - 当前 `v0.2.0` 手动分发包为本机 ad-hoc 签名、未经 Apple 公证，在另一台 Mac 上经浏览器或 Homebrew 下载后首次打开时仍会受 macOS Gatekeeper 拦截提示；具备 Developer ID 与公证后请切回默认 `--mode release` 路径。
