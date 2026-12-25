# 小瞳 Work v2 应用内 Ed25519 签名更新与 bsdiff 增量更新指南

本文档定义小瞳 Work v2（`xtwork_v2`）基于 `mygo v0.10.0` 的 **Ed25519 应用内签名更新** 与 **`bsdiff` 增量补丁（默认 `deltas: 3`）** 的密钥管理、构建配置、验签规则、暂存结构、两阶段原子上传、CI 校验及三端运行边界。整体正式发布流程与三端安装包约定见 [v0.2.0-release-and-distribution.md](v0.2.0-release-and-distribution.md)。

## 1. Ed25519 密钥生成、注入与保管

`mygo` 使用独立的 Ed25519 密钥对签署每个平台的更新归档（`.tar.gz`）和增量补丁（`.delta`），签名对象为文件字节流的 **SHA-256 摘要**（Base64 编码，64 字节签名；公钥为 32 字节 Base64）：

```bash
go run github.com/egoist/mygo/cmd/mygo@v0.10.0 keygen -o /path/to/secure-dir
```

命令会生成一对文件：

- `mygo-update.pub`：Base64 公钥，注入环境变量 `XTWORK_UPDATE_PUBLIC_KEY`（写入 `mygo.json` 的 `updates.publicKey`，并编译进客户端二进制）。
- `mygo-update.key`：Base64 私钥，注入环境变量 `MYGO_UPDATER_PRIVATE_KEY`（仅在正式签名构建步骤读取）。

**密钥保管红线**：

1. **绝不将 `mygo-update.key` 或任何真实私钥写入本仓库、日志、产物目录或测试夹具**。
2. 私钥仅保存在团队密码管理器与 GitHub Actions Secrets（`MYGO_UPDATER_PRIVATE_KEY`），公钥同步存入 Secrets（`XTWORK_UPDATE_PUBLIC_KEY`）。
3. `scripts/build-desktop.mjs` 读取 `MYGO_UPDATER_PRIVATE_KEY` 后会立即将其从当前进程环境删除，仅在调用 `mygo build` 的单次子进程中按需注入；`pnpm`/`npm`/冒烟测试/`aws` 等无关子进程均无法继承私钥。
4. 已安装客户端只接受与内嵌公钥匹配的私钥签名：丢失私钥会导致已安装客户端无法完成应用内更新；私钥泄露则等同于任意代码发布风险。

## 2. 构建配置与 `XTWORK_UPDATE_DELTAS` 覆盖

`scripts/build-desktop.mjs` 在检测到 `XTWORK_UPDATE_PUBLIC_KEY` 时向生成的 `mygo.json` 写入：

```json
{
  "updates": {
    "url": "https://xiaotongwork.skykale.cn/xtwork-v2/updates",
    "publicKey": "<XTWORK_UPDATE_PUBLIC_KEY>",
    "deltas": 3
  }
}
```

- 默认 `deltas: 3`，可通过环境变量 `XTWORK_UPDATE_DELTAS` 覆盖为 `0..10` 之间的非负整数（`0` 表示不生成增量补丁）。
- 传入非法值（负数、小数、超上限、非数字字符串）时，`parseUpdateDeltasCount` 与 `parseReleaseBuildOptions` 会**立即抛错中止**，绝不静默回退。
- 传入 `--manual-update-only` 且不提供公钥/私钥时，保持原样不启用 `config.updates`，也不会产出更新清单或增量补丁。

## 3. 从 `v0.2.1` 基线到 `v0.2.2+` 的 `bsdiff` 增量生命周期

`mygo build` 在启用签名更新且 `deltas > 0` 时，会向 `updates.url`（`https://xiaotongwork.skykale.cn/xtwork-v2/updates/update-<target>.json`）查询当前已发布的线上清单，并按目标平台独立维护最近 `N` 个版本的增量窗口（默认 `N = 3`）：

| 发布阶段 | 线上前置状态 | `mygo build` 行为 | `update-<target>.json` 中的 `deltas` / `previous` |
| --- | --- | --- | --- |
| `v0.2.1`（基线版） | `xtwork-v2/updates/` 尚无 `update-<target>.json`（HTTP 404） | 正常签名生成整包 `xtwork-v2-0.2.1-<target>.tar.gz` 与清单，跳过增量并打印提示 | `deltas` 与 `previous` 字段均省略（`mygo` 使用 `omitempty`，不会输出 `[]` 或 `null`） |
| `v0.2.2`（首个增量版） | `0.2.1` 清单与 `.tar.gz` 已发布在 R2 | 拉取 `0.2.1` 清单与归档并用 `publicKey` 验签，基于 `bsdiff` 生成 `xtwork-v2-0.2.1-to-0.2.2-<target>.delta` 并签名 | `deltas`: `[0.2.1 -> 0.2.2]`；`previous`: `[0.2.1]` |
| `v0.2.3` | `0.2.2` 已发布（`previous` 含 `0.2.1`） | 依次基于 `0.2.2`、`0.2.1` 生成 2 份 `.delta` 并签名 | `deltas`: `[0.2.2 -> 0.2.3, 0.2.1 -> 0.2.3]`；`previous`: `[0.2.2, 0.2.1]` |
| `v0.2.4` | `0.2.3` 已发布（`previous` 含 `0.2.2`, `0.2.1`） | 依次基于 `0.2.3`、`0.2.2`、`0.2.1` 生成 3 份 `.delta` 并签名 | `deltas`: `[0.2.3, 0.2.2, 0.2.1 -> 0.2.4]`；`previous`: `[0.2.3, 0.2.2]` |
| `v0.2.5+` | 滑动窗口已满（3 版本） | 为最近 3 个版本生成 `.delta`；早于窗口的版本（如 `0.2.1`）客户端自动下载完整 `.tar.gz` | `deltas` 最多 3 条；`previous` 最多 `N - 1 = 2` 条 |

补充规则：

- 若某个增量补丁字节大小不小于主整包（`delta.size >= archive.size`），`mygo build` 会自动丢弃该补丁，客户端直接走整包更新。
- 客户端应用 `.delta` 时会逐文件校验目标大小与 SHA-256；若本地安装目录被外部修改导致补丁校验失败，`mygo.Updater` 会自动回退下载并校验完整 `.tar.gz`，不会破坏现有安装。
- 线上 R2 桶中**必须保留历史版本的 `.tar.gz`**（至少覆盖最近 `deltas` 个版本），否则下一版构建无法拉取基线归档生成增量补丁。
- **`previous[].url` 路径迁移说明**：`mygo` 生成下一版清单时会沿用旧清单里的 `previous[].url`；若未来需要迁移 `updates.url` 域名或目录前缀，须在切换版本临时设置 `XTWORK_UPDATE_DELTAS=0` 建立新路径基线，或将旧归档同步迁移并保证 `previous[].url` 均落在新前缀下，否则 `verifyEd25519UpdateManifest` 会按前缀隔离规则拦截指向旧前缀的 `previous[].url`。

## 4. 清单结构、Ed25519 验签与隔离暂存

每个平台目标（`darwin-arm64`、`windows-amd64`、`linux-arm64`）对应独立清单 `update-<target>.json`：

- 整包文件名：`xtwork-v2-<version>-<target>.tar.gz`
- 增量补丁文件名：`xtwork-v2-<from>-to-<version>-<target>.delta`

`scripts/release-verification.mjs` 中的 `verifyEd25519UpdateManifest` 在校验与暂存阶段执行完整强校验：

1. **主整包校验**：`version`、隔离 URL（严格等于 `https://xiaotongwork.skykale.cn/xtwork-v2/updates/<slug>-<version>-<target>.tar.gz`）、本地文件真实字节大小等于 `size`、使用 `XTWORK_UPDATE_PUBLIC_KEY` 校验整包 SHA-256 的 Ed25519 签名。
2. **增量补丁校验（`deltas[]`）**：
   - `from` 为合法 SemVer、不等于目标版本、且在 `deltas[]` 内无重复；
   - `url` 严格匹配 `${expectedUpdateUrl}/${slug}-${from}-to-${version}-${target}.delta`；
   - 同目录存在对应 `.delta` 文件，真实字节数等于 `delta.size` 且满足 `0 < delta.size < manifest.size`；
   - 使用 `XTWORK_UPDATE_PUBLIC_KEY` 校验 `.delta` 文件 SHA-256 的 Ed25519 签名。
3. **历史基线结构校验（`previous[]`）**：存在时核对每条记录的 `version`（合法 SemVer、不重复且不等于目标版本）、`url` 前缀为 `${expectedUpdateUrl}/` 且为直接文件名、正整数 `size` 以及合法 64 字节 Base64 `signature`。

通过校验后，`stageReleaseBundle` 会将 `.tar.gz`、全部经清单引用且验签通过的 `*.delta` 以及 `update-<target>.json` 一并暂存到 `<stageDir>/r2-updates/xtwork-v2/updates/`，并在 `<stageDir>/release-manifest.json` 的 `signedUpdateAssets[].deltas` 记录文件名、来源版本、大小与 SHA-256 供审计。`*.delta` 与 `update-*.json` 严禁进入 `github-release/` 公开安装包目录。

## 5. 两阶段原子 R2 上传顺序、防覆盖与防降级门禁

无论使用单端构建上传（`node scripts/build-desktop.mjs --release --upload`）还是对三端汇总暂存目录执行独立批量上传（`node scripts/upload-r2-updates.mjs`），均复用 `scripts/release-verification.mjs` 的同一套校验与执行引擎，且 **`xtwork-v2/updates/` 仅允许存放 `.tar.gz`、`*.delta` 与 `update-<target>.json`**（`.dmg` / `-setup-*.exe` / `.deb` / `.rpm` 等公开安装器仅通过 GitHub Release 分发）：

1. **`release-manifest.json` 强制验收门禁**：`scripts/upload-r2-updates.mjs` 不提供 `--version` 覆写参数，版本唯一来源于暂存目录中的 `release-manifest.json`。缺失 `release-manifest.json`、`verified !== true`、`errors` 非空、`manualUpdateOnly !== false`、目标集合不一致或任一 `.tar.gz` / `*.delta` 的实测 `size`/`sha256` 与 `release-manifest.json` 不匹配时立即拒绝上传。默认仅接受 `mode === "release"`；本地确需演练或上传已验签候选包时须显式传入 `--allow-candidate-signed-updates`（CI 永不默认开启，且仍要求 `verified === true`）。
2. **前置全量重验与跨宿主 Windows 拦截**：上传前强制使用 `XTWORK_UPDATE_PUBLIC_KEY` 重验每个目标的 `update-<target>.json`、`.tar.gz` 与全部 `*.delta` 的 Ed25519 签名，并在执行前再次实测本地文件 `size` 与 `sha256` 防止校验后篡改。单端 `scripts/build-desktop.mjs --upload` 在非 Windows 宿主构建 Windows 目标时默认拒绝上传（因未实测 Authenticode），除非显式传入 `--allow-unsigned-windows-cross-upload`。
3. **前缀硬红线**：只允许上传到 `xtwork-v2/updates` 前缀，拒绝任何触碰桶根目录 `latest.yml`、`latest-linux.yml`、`latest.json`、`*.blockmap`、安装器文件、符号链接或越权目录的输入，确保与旧版 Electron（`0.1.20`）更新镜像彻底隔离。
4. **线上清单防降级与同版保护**：真实上传（非 `--dry-run`）执行前，逐个 target 请求线上 `${updateUrl}/update-${target}.json`：
   - `404`：视为首个签名基线，放行上传；
   - `200`：按 SemVer 比较线上 `version` 与待传版本——若线上版本更高（降级）**永远拒绝中止**；若版本相同，默认拒绝中止，仅在显式传入 `--allow-republish` 时允许幂等重发；
   - 非 `200/404`（如 `503`）、超时或 JSON 无效：立即中止，绝不在读取故障时盲写。
5. **不可变对象防覆盖保护（`head-object` + `sha256` 元数据）**：
   - 上传每个不可变文件（`.tar.gz` / `*.delta`）时均写入对象元数据 `--metadata sha256=<hex>`；
   - 上传前先通过 `aws s3api head-object` 检查远端 key：若 `404` 则正常上传；若已存在且远端 `ContentLength` 与 `Metadata.sha256`（不区分大小写）与本地完全一致则幂等跳过；若存在但大小/哈希不符、缺少 `sha256` 元数据或发生非 `404` 错误，**立即中止，绝不覆盖不可变对象，也绝不继续上传清单**。
6. **严格两阶段顺序**：
   - **第一阶段（不可变产物）**：按顺序校验并上传全部 `.tar.gz` 与全部 `*.delta`，统一设置 `Cache-Control: public, max-age=31536000, immutable`。任一文件失败即中止，绝不进入第二阶段。
   - **第二阶段（可变清单）**：仅当全部不可变文件上传或幂等跳过后，才上传全部 `update-<target>.json`，统一设置 `Cache-Control: no-store`。这样已安装客户端永远不会读到指向尚未就绪归档或补丁的清单。

### 本地与 CI 独立上传命令

演练验证（无需 R2 凭据，强制校验 `release-manifest.json`、完整 Ed25519 签名与两阶段计划）：

```bash
XTWORK_UPDATE_PUBLIC_KEY="<base64-pub>" \
node scripts/upload-r2-updates.mjs \
  --stage-dir ".build/release-stage/v0.2.2" \
  --dry-run
```

维护者人工确认后执行实际 R2 原子上传（如需同版本幂等重发可额外显式附加 `--allow-republish`）：

```bash
XTWORK_UPDATE_PUBLIC_KEY="<base64-pub>" \
R2_ACCOUNT_ID="<account-id>" \
R2_BUCKET="<bucket>" \
R2_ACCESS_KEY_ID="<access-key>" \
R2_SECRET_ACCESS_KEY="<secret-key>" \
node scripts/upload-r2-updates.mjs \
  --stage-dir ".build/release-stage/v0.2.2"
```

## 6. CI 工作流对齐（`.github/workflows/desktop-release.yml`）

在 `mode: release` + `updates_mode: signed` 下：

- `build` 作业在 macOS ARM64、Windows x64、Linux ARM64 分别以默认 `deltas: 3` 构建并调用 `verify-release-artifacts.mjs --mode release --stage-dir ...` 暂存单端产物（含 `r2-updates/xtwork-v2/updates/*.delta`）。
- `assemble` 作业完整汇总三端 `r2-updates/xtwork-v2/updates/` 下的 `.tar.gz`、`*.delta` 与 `update-<target>.json`，执行 `--verify-bundle --mode release` 复验整包，随后自动执行 `node scripts/upload-r2-updates.mjs --stage-dir ".build/release-stage/v${RELEASE_VERSION}" --dry-run` 验证最终三端 R2 暂存目录的签名与两阶段上传计划。
- 工作流继续遵循“不自动向线上 R2 或 GitHub Release 写数据”原则，由维护者人工签核后再执行外部发布。

## 7. 平台应用内自更新边界

`mygo.Updater` 通过原地替换应用目录完成自更新，因此取决于当前进程是否对安装目录具备写权限：

| 平台与安装形态 | 应用内自更新与 `bsdiff` 增量 | 说明 |
| --- | --- | --- |
| **macOS**（`.dmg` 拖入 `/Applications` 或 `~/Applications` 的 `.app`） | 支持 | 退出后替换 `.app` 包，保留 Dock 图标；增量更新始终完整携带公证票据 `Contents/CodeResources` |
| **Windows**（NSIS 安装器默认安装至 `%LOCALAPPDATA%\Programs\小瞳 Work v2`） | 支持 | 当前用户目录可写，按 `.mygo-files` 替换应用文件并保留 `Uninstall.exe` 与 `.xtwork-v2-install-marker` |
| **Linux 便携包**（解压 `.tar.gz` 到 `~/.local/...` 等用户目录） | 支持 | 当前用户对安装目录可写，支持 `update-linux-arm64.json` 签名更新与增量补丁 |
| **Linux 系统包**（`.deb` / `.rpm` 由包管理器安装至 `/opt`） | 不适用（由包管理器升级） | `/opt` 对普通用户只读，`mygo.Updater.Enabled()` 返回 `false`，用户通过新版本 `.deb` / `.rpm` 升级 |
