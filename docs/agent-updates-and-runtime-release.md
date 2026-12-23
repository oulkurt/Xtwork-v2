# Agent 更新稳定性、随包小瞳排除与独立 Runtime 发布路线

本文档记录小瞳 Work v2（`xtwork_v2`）在 Agent 更新链路上的根因修复（[087-agent-update-stability-and-bundled-pi.patch](../overlay/patches/087-agent-update-stability-and-bundled-pi.patch)），以及面向后续阶段的随包 Pi Runtime 独立发布现状与可行路线。

## 1. 背景与根因

1. **刷新时更新候选闪烁（Codex 一会有一会没）**：
   - 提供方探测（如 `CodexProvider`）构造基础快照时不传 `driver`，因此基础快照的 `versionAdvisory` 为 `undefined`；版本建议在异步 `enrichSnapshot` 完成后补发。
   - 此前 `makeManagedServerProvider` 在每次刷新拿到基础快照后直接覆盖并发布 `versionAdvisory: undefined`，导致前端 `ProviderUpdatesAction`、`useUpdateEverything`、`UpdateEverythingDialog` 和设置卡片在异步富化完成前瞬间丢失更新候选，随后又重新出现。
2. **内置随包小瞳 Agent 出现在单个与批量更新且必然失败**：
   - 桌面壳层（[shell/config.go](../shell/config.go)）通过 `XTWORK_PI_BINARY` 指向只读应用资源目录中的 `<resources>/runtime/pi/pi`，服务端通过 `bundledPi` 注入 `xtworkPi`。
   - 上游 `PiDriver` 将非包管理器/非 `node_modules` 路径默认回退为原生自更新（`pi update --self`）并查询 npm 上 `@earendil-works/pi-coding-agent` 的最新版，导致随包小瞳 Agent 被标记为可一键升级并在只读应用包内必然失败。
3. **纯提供方升级时「更新机器」弹窗出现空列**：
   - `UpdateEverythingDialog` 固定渲染 4 列（`Machine`、`小瞳 Work`、`Providers` 及运行中会话提示列），在仅有外部提供方升级、无应用或服务端版本升级时，`小瞳 Work` 列全部为空。

## 2. 修复设计与不变量

### 2.1 单一负责人维护临时版本结论

- **`packages/provider-core/src/server/managedProvider.ts` 作为临时 `versionAdvisory` 保护的唯一负责人**：
  - 仅在同 `instanceId`、同 `driver`、刷新前后均 `enabled && installed`、有效安装版本（`installedVersion ?? version`）一致且与旧建议的 `currentVersion` 一致、安装身份与维护能力（含 `latestVersionCacheKey`）未变更、且未关闭 `enableProviderUpdateChecks` 时，在异步富化尚未返回前延续上一次有效 `versionAdvisory`。
  - 覆盖手动 `refresh`、定时 `refreshOnInterval`、设置流 `streamSettings`（含 `checkProviderOnSettingsChange === false` 提前清空分支）、`refreshUsage` 与冷启动基线回填全链路：仅在确需继承临时建议时调用非 `fresh` 的 `resolveMaintenance()` 与可选 `resolveInstallationIdentity` 校验安装身份，冷启动首帧不阻塞就绪快照发布，空闲刷新不触发重复联网查询（保留 `ProviderLatestVersions`、`ClaudeMaintenance` 与 `MuseDriver` 缓存语义）。
  - `makeCachedProviderMaintenanceResolution` 支持可选 `resolveKey`（`resolveProviderBinaryIdentityEffect` 按规范 `resolvedCommandPath + realPath` 生成本地无联网键），`PiDriver` 与 `CodexDriver` 在同一安装下命中 1 小时缓存、零额外进程/联网开销，一旦软链接或 `PATH` 目标切换（例如外部同版 Pi 切至随包 Pi）则立即失效旧缓存并重判维护能力，不再残留至缓存过期。
  - 发生版本变更、禁用、卸载、切换安装路径/包管理器或关闭 `enableProviderUpdateChecks` 时，立即清空临时结论，不继承陈旧建议。
  - 若当次异步 `enrichSnapshot` 抛错或结束时未发布新结论，主动落盘明确的终态 `unknown`（`status: "unknown", latestVersion: null`），既不保留旧的 `behind_latest`，也不误判为 `current`（已最新）。
  - 刷新与富化按 `enrichmentGeneration` 严格隔离，乱序到达的旧世代富化结果被直接丢弃。
- **`apps/server/src/provider/ProviderRegistry.ts` 保持薄合并层**：
  - `mergeProviderSnapshot` 绝不替内层补回已显式清空的 `versionAdvisory: undefined`（避免双层恢复导致切换安装或关闭更新检查后陈旧提示复活）。
  - 仅在同实例同驱动同 `checkedAt` 且新旧均带 `versionAdvisory` 时防止更早的 `versionAdvisory.checkedAt` 反向覆盖更新后的富化结果。
  - 在 `syncLiveSources` 检测到实例重建（`rebuiltInstanceIds`）时同步清除旧 `versionAdvisory`。

### 2.2 基于宿主明确配置排除随包小瞳 Agent

- **宿主显式透传配置**：
  - `ProviderHost` 新增可选字段 `bundledPiBinaryPath`，由 `ProviderHostLive` 从 `serverSettings.bundledPi?.config.binaryPath ?? environment.XTWORK_PI_BINARY` 显式注入，不通过扫描 `launch.mjs` 内容或文件体积猜测来源。
- **规范路径与别名一致性**：
  - `packages/provider-pi/src/server/driver.ts` 将宿主配置的 `bundledPiBinaryPath`（或 `HostProcess.Environment.XTWORK_PI_BINARY`）与候选二进制同时解析 `resolveCommandPath` 与 `realPath`，并在大小写不敏感平台（macOS/Windows）做一致规范化，确保直接路径、相对路径、`PATH` 命中与符号链接别名结果完全一致。
  - 命中随包 Pi 时，维护解析器返回 `{ provider: "pi", packageName: null, update: null, latestVersion: null }`：
    - 后端 `ProviderMaintenanceRunner.updateProvider` 拒绝执行并返回 `ServerProviderUpdateError`，绝不派生更新命令；
    - 版本建议不向 npm 发起查询，返回 `canUpdate: false`、`status: "unknown"`；
    - 前端单个设置更新、批量 `ProviderUpdatesAction` 与 `UpdateEverythingDialog` 全部自动排除随包小瞳 Agent；
    - 与随包 Pi 共存、指向独立安装路径（如独立 npm/Homebrew/mise 安装）的 Pi 实例不受影响，保持正常版本检测与一键/批量升级。

### 2.3 批量更新弹窗去掉空列与确认一致性

- `apps/web/src/components/sidebar/UpdateEverythingDialog.tsx`：
  - 仅当 `version !== null` 或存在 `row.app !== null || row.skipped !== null` 的更新行时渲染 `小瞳 Work` 列；仅存在重启机器时渲染运行中线程列。纯提供方升级时只显示 `Machine` 与 `Providers` 两列，无空列。
  - 保留正常的桌面应用更新、远程服务端更新与跳过原因展示。
  - 当 `updating.length === 0` 时禁用确认按钮，确保确认内容、计数与实际执行列表一致。

## 3. 独立 Runtime 发布：现状分析与可行路线（本轮不实现下载器）

### 3.1 当前项目现状

- **构建耦合在桌面安装包内**：[runtime/pi/package.json](../runtime/pi/package.json) 精确锁定 `@earendil-works/pi-coding-agent`（当前 `1.10.0`），由 [scripts/build-desktop.mjs](../scripts/build-desktop.mjs) 执行 `npm ci --omit=dev` 并经 [scripts/desktop-packaging.mjs](../scripts/desktop-packaging.mjs) 的 `pruneBundledPiRuntime` 裁剪后打入 `<resources>/runtime/pi/`。
- **启动入口与环境隔离**：[shell/config.go](../shell/config.go) 在宿主未覆写 `XTWORK_PI_BINARY` 时默认指向 `<resources>/runtime/pi/pi`（Windows 为 `pi.cmd`），入口脚本调用随包 Node 执行 [runtime/pi/launch.mjs](../runtime/pi/launch.mjs)。
- **只读与签名边界**：macOS 正式包受 `codesign --verify --deep --strict`、Hardened Runtime 与公证票据约束（参见 [v0.2.0 正式发布指南](v0.2.0-release-and-distribution.md)），应用包内 `Contents/Resources/` 不可就地修改；Windows/Linux 系统安装目录同样存在权限和卸载守卫约束。
- **已有可复用发布基础设施**：当前已具备独立更新源前缀 `https://xiaotongwork.skykale.cn/xtwork-v2/updates`、Ed25519 签名校验（[scripts/release-verification.mjs](../scripts/release-verification.mjs)）和桌面壳层更新流（[shell/updates.go](../shell/updates.go)）。

### 3.2 简明可行路线

1. **版本化用户目录托管（只读基线 + 可写覆写）**：
   - 将独立发布的 Pi Runtime 解压至用户数据目录 `<dataDir>/runtime/pi/releases/<version>/`，通过原子写入 `<dataDir>/runtime/pi/current.json` 切换活跃版本，安装包内 `<resources>/runtime/pi` 始终作为只读出厂基线与兜底。
2. **独立签名清单与兼容门槛**：
   - 在 `/xtwork-v2/updates/` 下增设独立清单（如 `runtime-pi-manifest.json`），沿用同一套 Ed25519 公钥验签；清单字段包含 `version`、`minAppVersion`、`maxAppVersion`、`nodeMajor`、`sha256`、`url` 与 `signature`。
   - 当前随包 Pi 为纯 JS 裁剪产物，可先按跨平台单包分发；若未来引入原生模块（`.node`/`.dylib`），须按 `os-arch` 分发并遵循平台代码签名要求（不得在 macOS 放宽 Library Validation）。
3. **宿主启动解析与既有识别无缝衔接**：
   - [shell/config.go](../shell/config.go) 启动优先级设为：`显式环境 XTWORK_PI_BINARY` > `校验通过的 <dataDir>/runtime/pi/current` > `随包基线 <resources>/runtime/pi`。
   - 因为本轮已基于宿主传入的 `XTWORK_PI_BINARY` / `bundledPiBinaryPath` 规范路径识别随包 Runtime，未来切换到托管目录后依然自动与外部手工安装的 Pi 区分，不会误走 `pi update --self`。
4. **安全切换与自动回滚**：
   - 下载与验签在后台独立目录完成，仅在无运行中会话或用户确认重启内嵌网关时切换；切换前执行 `--version` 与一次短时 RPC 握手自检，失败则自动回退至上一个已验证版本或出厂基线。

## 4. 验证与回归命令

```sh
node scripts/prepare.mjs
(cd .build/t3code/packages/provider-core && pnpm run typecheck && pnpm exec vp test run src/server/managedProvider.test.ts)
(cd .build/t3code/packages/provider-pi && pnpm run typecheck && pnpm exec vp test run src/server/driver.test.ts src/server/status.test.ts)
(cd .build/t3code/apps/server && pnpm run typecheck && pnpm exec vp test run src/provider/ProviderRegistry.test.ts src/provider/providerMaintenanceRunner.test.ts src/provider/Drivers/ClaudeMaintenance.test.ts src/provider/Drivers/CodexDriver.test.ts)
(cd .build/t3code/apps/web && pnpm exec vp run typecheck && pnpm exec vp test run src/components/ProviderUpdateLaunchNotification.logic.test.ts src/components/sidebar/updateEverything.logic.test.ts src/components/ProviderUpdatesAction.browser.test.tsx src/components/sidebar/SidebarUpdatePill.browser.test.tsx)
node scripts/check-all.mjs
node scripts/check-repo-invariants.mjs --diff HEAD
```
