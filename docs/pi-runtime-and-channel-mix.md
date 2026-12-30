# Pi 1.10.0 与渠道 Mix 路由

## 范围

小瞳 Work 的 bundled Pi runtime 目标版本是 Pi 1.10.0。渠道能力矩阵由 `runtime/providerCatalog.ts` 提供，版本标识为 `pi-1.10.0-v1`。它为各供应商记录协议、认证方式、模型能力、连通性验证策略和验证等级。

Pi 的运行时配置由 `runtime/gateway.ts` 编译到 `models.json` 与 `settings.json`。渠道元数据与 `mixEnabled` 持久化在 `<dataDir>/channels/channels.json`。API Key、OAuth access token 和 refresh token 只进入系统 SecretStore，HTTP 返回值和 renderer payload 只包含脱敏渠道信息。

## 插件创建的渠道

[插件 API 2](plugin-api-v2.md) 允许已授权的插件创建一个 `plugin-<插件 ID>` 自定义 OpenAI Chat Completions 渠道。首次启用清单中的模型，后续轮换凭据保留用户选择和 Mix 设置。`channels.json` 中的 `pluginOwner` 标记归属，手动更换凭据即移除归属。模型请求、测试连接与查询模型列表共用插件渠道的公网 DNS 校验。密钥写入和网关刷新走既有渠道管理流程。

## 渠道 Mix

每个渠道有独立的 `mixEnabled` 布尔值，创建和更新渠道时都可以设置。旧数据加载时缺少该字段会按 `false` 处理，因此 Mix 是显式 opt-in。

开启 Mix 后，网关只从该渠道中选择启用模型，并按 `selectMixCandidates` 的规则保留候选。候选需通过可用模型名单检查，并按 API 归组。网关选用模型最多的一组，数量相同时优先使用渠道默认 API。有效候选不足两个时不会暴露合成模型。

满足条件的渠道会暴露一个 `<channel-id>/mix` 模型。合成模型的 reasoning、上下文窗口、最大输出 token 和图片输入能力取所有候选的共同能力边界。请求 Mix 时，Pi 网关按候选状态选择实际模型，并在候选失败时尝试下一个候选。

## 评分、冷却与重试

Mix 候选维护内存中的连通性和 TTFB 状态。连通性得分占 62.5%，速度得分占 37.5%。TTFB 使用 alpha 为 `0.3` 的 EWMA 更新。候选处于冷却期时得分为负值，正常候选优先。

候选失败后进入冷却，首次 60 秒，连续失败时逐次翻倍，最长 30 分钟。成功后清零连续失败次数和冷却时间。冷却只降低排序优先级，仍可能尝试该候选。

网关仅在尚未向客户端发送响应头时切换候选。HTTP 408、429、5xx 或 `fetchImpl` 抛出的网络异常都会触发冷却并尝试下一候选。其他 HTTP 错误直接返回。客户端取消请求时停止尝试。

若全部候选都因网络异常未返回响应，网关返回 `502 upstream_unreachable`。若前面收到过可重试的 HTTP 响应，后续候选均因网络异常失败，则返回保留的最近一次 HTTP 响应。

这些状态只用于当前网关进程的路由选择，渠道凭据和冷却状态不会写入 `channels.json`。

## 前端开关

设置页的模型渠道面板由 `overlay/files/apps/web/src/components/settings/XtworkModelChannelsSettings.tsx` 提供。新建和编辑渠道的表单都有「Mix 模式」开关。新建时默认关闭，编辑时读取现有值，保存时通过创建或更新 API 提交 `mixEnabled`。团队渠道的不可变字段和凭据边界继续由服务端校验。

## 小瞳工牌

在桌面主环境的聊天编辑器中单独粘贴一行 `【小瞳工牌·XTWORK】`。可以拎住挂绳或卡身拖到模型按钮上，看到暖白色提示后松手，也可以点卡身或按 Enter 验证。按 Esc 收起。邀请只打开工牌，不会发送消息，也不授予模型权限。

企业微信验证和模型授权沿用「设置 → 模型渠道」。只有原来没有可用模型、验证前后都为空白的新对话，才会自动选用获授权的公司模型。已有文字、附件或个人模型会保留。渠道目录刷新不会让草稿在个人与公司之间自动切换。

使用公司渠道时，模型旁会显示当前小瞳头像的小工牌。可以点开重验，或通过「管理」前往设置退出。`xiaotong-work-team/mix` 属于公司，个人渠道的 `mix` 不显示工牌。下图来自隔离环境的产品实测，企业验证和模型目录使用本地模拟响应。

![无模型新对话中的工牌邀请](screenshots/company-badge-invitation-light.png)

![深色模式下的公司 Mix 和工牌详情](screenshots/company-badge-mix-dark.png)

## Windows 命令执行与环境隔离

Windows 打包版通过两条调用链规避新版 Node 直接 `spawn` `.cmd`/`.bat` 触发的 `EINVAL`：

- **Server → Pi CLI**：[runtime/pi/pi.cmd](../runtime/pi/pi.cmd) 采用规范两行 shim（`"%~dp0..\..\node\bin\node.exe" "%~dp0launch.mjs" %*`），`packages/shared/src/shell.ts` 中的 `nodeScriptCmdShim` 与 `resolveSpawnCommand` 在启动 Pi（含总主管、子智能体、状态探测与文本生成）时将其直接解包为 `node.exe` + `launch.mjs`（`shell: false`），不经过 `cmd.exe`，兼容含空格与中文的安装目录和引号参数。
- **Pi CLI → 命令执行（Windows 原生 Git Bash 优先 + PowerShell 平滑回退）**：[runtime/gateway.ts](../runtime/gateway.ts) 不再使用 `.cmd` 包装脚本（已移除 `runtime/pi/pi-shell.cmd`），而是按优先级探测本机原生 Git Bash（`.exe` 直接启动，不触发 Node `.cmd` `EINVAL`）：① 显式 `XTWORK_WINDOWS_BASH_PATH` → ② 标准安装路径（`%ProgramFiles%\Git\bin\bash.exe`、`%ProgramFiles(x86)%\Git\bin\bash.exe`、`%LocalAppData%\Programs\Git\bin\bash.exe`）→ ③ `PATH` 中 `git.exe` 反推 `<GitRoot>\bin\bash.exe`（兼容 `cmd`、`bin`、`mingw64\bin`、`ucrt64\bin`、`clangarm64\bin`、`mingw32\bin`）→ ④ `PATH` 中过滤掉 WSL 后的 `bash.exe`。默认模式（`XTWORK_WINDOWS_SHELL=auto`，支持 `auto|git-bash|powershell`）下，命中原生 Git Bash 时写入 `{ shellPath: gitBashPath, defaultTools: ["read", "bash", "edit", "write", "ls", "find", "grep"] }`；未命中或显式设置 `XTWORK_WINDOWS_SHELL=powershell` 时平滑回退 `defaultTools: ["read", "powershell", "edit", "write", "ls", "find", "grep"]` 且不写 `shellPath`（优先 `pwsh.exe`，默认回退系统 `powershell.exe`）。POSIX（macOS/Linux）保持 `shellPath: posix.join(piDir, "pi-shell")` 并通过 `defaultTools: ["+ls", "+find", "+grep"]` 启用只读目录工具。
- **凭据脱敏、严格 WSL 排除与双向会话协调**：`packages/provider-pi/src/server/mcpExtensionSource.ts` 在 Windows 下复用同一原生 Git Bash 探测与 WSL 排除规则（大小写不敏感拦截 `%SystemRoot%` 及常规路径下 `System32`/`Sysnative`/`SysWOW64` 与 `WindowsApps` 中的 WSL `bash.exe`/`bash`），按 env/`PATH` 缓存探测结果，并以 `defaultActive: false` 包装 `powershell` 与 `bash` 工具的 `spawnHook`（且在自定义 `bash` `operations.exec` 中显式传入 `{ shellPath }` 并复用环境清洗，防止 `getShellConfig()` 无参退化或绕过），大小写不敏感地剥离 `XTWORK_MODEL_GATEWAY_TOKEN`、`XTWORK_MODEL_UPSTREAM_KEY_FILE`、`T3_MCP_BEARER_TOKEN`、`T3_MCP_URL`、注入 `PYTHONUTF8=1` 且保留 `approval-required` 审批拦截。`reconcileWindowsShellTool()` 严格跳过 `readOnlyWorkThread` 与 `teamSession`，在默认 `auto` 模式下支持双向协调：存在原生 Git Bash 时将历史仅含 `powershell` 的会话切回 `bash`，无原生 Git Bash（或仅剩 WSL / 显式 `XTWORK_WINDOWS_SHELL=powershell`）时将仅含 `bash` 的会话回退为 `powershell`。

## 运行环境感知与随包工具链保障

通过 [runtime/pi/launch.mjs](../runtime/pi/launch.mjs)、[runtime/pi/launch-env.mjs](../runtime/pi/launch-env.mjs)、[shell/config.go](../shell/config.go)、[runtime/pi/system-prompt.md](../runtime/pi/system-prompt.md) 与 [105-agent-harness-runtime-environment.patch](../overlay/patches/105-agent-harness-runtime-environment.patch)，内置小瞳 Agent 与服务端管理的外部编码 Agent 共享显式运行环境感知和随包工具链兜底能力：

- **随包 Node 透传与 `S3` 兜底顺序**：三端打包统一将随包 `node` / `node.exe` 置于 `resources/node/bin`。`shell/config.go` 在 Windows 下大小写不敏感合并并去重 `Path`/`PATH` 键、在 POSIX 下严格区分 `PATH` 与 `path`/`Path`，始终将 `XTWORK_BUNDLED_NODE_BIN` 置于 `PATH` 最末尾（用户自装 Node 优先）；`runtime/pi/launch-env.mjs` 将 `XTWORK_BUNDLED_NODE_BIN` 以及 Windows 下的 `PYTHONUTF8`、`MSYS_NO_PATHCONV`、`MSYS2_ARG_CONV_EXCL`、`XTWORK_WINDOWS_SHELL`、`XTWORK_WINDOWS_BASH_PATH` 加入环境变量白名单（同时继续过滤无关敏感变量），由 `runtime/pi/launch.mjs` 无条件调用后启动 Pi CLI；`os-jank.ts`、`packages/provider-core/src/server/instanceEnvironment.ts`、`packages/provider-acp-registry/src/server/AcpRegistrySupport.ts` 及 Pi Windows `spawnHook`（覆盖 `powershell` 与 `bash`）均保证 Windows `Path`/`PATH` 单键合并去重且维持 `XTWORK_BUNDLED_NODE_BIN` 在末尾兜底；Windows 子 Shell 未显式设置 `PYTHONUTF8` 时默认注入 `PYTHONUTF8=1`。
- **单源动态 `<runtime_environment>` 注入（零陈旧、不污染持久化历史）**：`packages/provider-core/src/server/runtimeEnvironment.ts` 以纯字符串单源 `RUNTIME_ENVIRONMENT_FORMATTER_SOURCE` 驱动 `formatRuntimeEnvironmentBlock` / `formatRuntimeEnvironmentBody`（避免 bundler 对 `.toString()` 注入辅助函数）：
  - 内置小瞳 Agent 在 `mcpExtensionSource.ts` 的 `before_agent_start` 中先完成 `reconcileWindowsShellTool()`，再紧跟调用 `resolveRuntimeEnvironmentInstructions()` 按独立 `sections.runtime_environment` 写入无外层标签正文（由 Pi 1.10 自动外包 `<runtime_environment>`，避免双重标签；`forceSystemPrompt` 与无 `sections` 回退仍使用带标签完整块），并按当前 env/`PATH` 缓存 Windows Git Bash 与 PowerShell 可执行文件探测结果，确保 `activeTools`、`shellExecutable` 与 `<runtime_environment>` 零漂移同步，覆盖主对话、领航员、委派子任务、只读工作线程、团队频道与恢复会话；团队频道与无 Shell / 只读会话严禁虚报可执行文件工具或 `node -e`。
  - Windows 激活 `bash`（原生 Git Bash）时，明确提示优先使用正斜杠 `/` 并用双引号包裹含空格/中文路径（避免未转义反斜杠被当作转义符），调用带 `/` 开关参数的原生 Windows 命令时使用 `MSYS_NO_PATHCONV=1` 前缀或双斜杠（如 `cmd //c`），保留 `PYTHONUTF8=1` 与严禁 WSL `bash.exe` 约束；激活 `powershell` 时明确禁止 PowerShell 5.1 不兼容的 Bash 惯用法（`&&`、`rm -rf`、`ls -la`、`cat << 'EOF'`、`export K=V`、`head`/`tail`/`grep`/`sed`/`awk`、`/dev/null`），给出 PowerShell 原生写法（`Get-ChildItem`、`Get-Content -Raw -Encoding utf8`、`Select-String`、`Remove-Item -Recurse -Force`、`$env:K = 'V'`、`$null`、`;` + `$LASTEXITCODE` / `if ($?)`）、含空格/中文路径引用（`& "C:\path with spaces\tool.exe"`），明确 `-Encoding utf8` 仅用于读取而写入无 BOM 的 UTF-8 文件应使用内置 `write`/`edit`、随包 `node -e` 或 `[IO.File]::WriteAllText($p, $s, [Text.UTF8Encoding]::new($false))`（禁用 PS 5.1 的 `>`、`Out-File` 与 `Set-Content -Encoding utf8`），并禁止主动调用 WSL `bash.exe`。
  - 外部编码 Agent 复用同一单源函数：Codex 通过每回合 `additionalContext.workspace_environment`、Claude 通过 `systemPrompt.append`（均不写入用户消息历史），其余外部 harness（ACP、OpenCode 等）通过 `ProviderTurnStartService` 仅在新建原生线程首轮注入，且绝不与 Pi 的 `before_agent_start` 重复叠加。

## 服务端自动派发模型解析与沙箱约束

服务端所有自动派发链路统一通过单源解析器 [XtworkModelSelectionResolver.ts](../overlay/files/apps/server/src/im/XtworkModelSelectionResolver.ts) 从实时 `ProviderRegistry` 目录与 `ServerSettings` 解析真实可用模型，彻底清除对 `xtwork/standard` 的硬编码：

- **统一优先级与旧会话自愈**：
  1. 目标会话已有 `thread.modelSelection`：若在实时目录中验证可用且满足沙箱约束则保留；若记录为已失效的 `xtwork/standard`、`default`、已隐藏或已下线模型，则自动跳过并向下解析，实现旧 IM / 团队 / 领航员会话的无感自愈。
  2. 目标领航员桌面固定对话 `leader.pinnedThreadId` 当前所选模型（通过目录与安全约束校验）。
  3. 任务显式绑定的 `projectId`、领航员 `leader.defaultProjectId` 与 `scratchProjectId` 的项目级 `defaultModelSelection` 覆盖（跳过在该项目中被禁用的实例）。
  4. 全局 `settings.defaultModelSelection`。
  5. 安全内置 Pi 回退：优先选用可见的非 custom 个人渠道真实模型（排除 `default`、`xtwork/standard` 与公司渠道）；若无个人渠道模型、用户已通过企业认证使实时 Pi 目录存在可见的非 custom 公司模型（`xiaotong-work-team/...`）且 `allowAuthenticatedCompanyFallback: true`，则优先选用网关默认或 `xiaotong-work-team/deepseek-flash` / 首个可见公司模型；仅当无个人且无公司模型且开发回退开启（`xtwork/standard` 真实存在于可见 Pi 目录）时，才回退 `xtwork/standard`。
  6. 若全部无可用模型，自动派发链路直接失败并返回清晰中文提示，绝不写入或派发 `xtwork/standard`；空白桌面领航员草稿（`ensureLeaderDesktopThread`）继续保持 `allowAuthenticatedCompanyFallback: false`，不自动选中公司模型。
- **受保护会话与只读工作线程的 `xtworkPi` 沙箱边界**：
  - `requireBuiltInPi: true`（仅接受 `instanceId === "xtworkPi" && driver === "pi"`）：应用于 **IM 受保护会话（`xtwork-im-*`、`XtworkImDispatch.ts`）**、**团队频道（`xtwork-team-*`、`teamService.ts`）** 与 **只读工作线程（`workspaceMode === "read"`、`XTWORK_READONLY_WORK_THREAD`、`XtworkLeaderWorkThreads.ts`）**。即使全局默认或领航员桌面会话选择了外部 CLI（如 Claude / Codex），这三条依赖 Pi 扩展钩子执行沙箱与只读工具限制的链路也绝不逃逸到外部 CLI。
  - `requireBuiltInPi: false`：应用于普通桌面领航员对话、`@提及`（`XtworkLeaderMentions.ts`）、后台任务队列（`XtworkLeaderTaskQueue.ts`）与可写工作线程（`workspaceMode === "write"`），因为这些路径通过标准 T3 MCP 协议暴露领航员工具，不依赖 Pi 专属沙箱钩子。

## 验证命令

```sh
node scripts/prepare.mjs
(cd .build/t3code/apps/server && pnpm run typecheck)
(cd .build/t3code/apps/web && pnpm exec vp run typecheck)
node --test runtime/providerCatalog.test.ts runtime/gateway.test.ts runtime/channelManager.test.ts
```

针对 Mix 与服务端模型解析的回归测试位于 `runtime/gateway.test.ts`、`runtime/channelManager.test.ts`、`runtime/providerCatalog.test.ts`、`overlay/files/apps/server/src/xtwork/modelChannelsRoutes.test.ts` 和 `overlay/files/apps/server/src/im/XtworkModelSelectionResolver.test.ts`。
