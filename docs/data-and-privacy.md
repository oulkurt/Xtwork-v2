# 数据与隐私说明

> 本文档与桌面客户端内置页面 **设置 → 关于 → 隐私政策（查看政策）**（应用内路由 `/settings/privacy`）配套。应用内版本无需登录账号、断网时也可完整查阅；[README 数据与隐私章节](../README.md#数据与隐私) 亦提供同步入口。

## 1. 保存在本机的内容

### 1.1 应用数据目录与常见文件

默认情况下，对话记录、附件与偏好保存在当前设备的应用数据目录 `<dataDir>`：

- macOS：`~/Library/Application Support/Xtwork-v2`
- Windows：`%AppData%\Xtwork-v2`
- Linux：`~/.config/Xtwork-v2`
- 自定义隔离目录：通过环境变量 `XTWORK_DATA_DIR` 指定（见 [shell/config.go](../shell/config.go)）

主要本机文件：

- `<dataDir>/userdata/statev2.sqlite`：对话、线程、任务与旧版导入账本。
- `<dataDir>/userdata/attachments/`：会话原生附件与旧版导入的安全副本。
- `<dataDir>/userdata/settings.json`、`keybindings.json`：偏好与快捷键设置。
- `<dataDir>/composer-drafts.json`（权限 `0600`，适用桌面端草稿落盘版本）：本机未发送草稿与待发图片/文件引用存档，单文件总额上限 `32 MiB`；全部草稿清空后自动移除。
- `<dataDir>/userdata/logs/`、`<dataDir>/backend.log`、`<dataDir>/userdata/browser-artifacts/`：本机运行日志与浏览器临时产物。
- `<dataDir>/channels/channels.json`（权限 `0600`）：脱敏渠道元数据，不存明文密钥或令牌。
- `<dataDir>/userdata/feedback-profile.json`：意见箱本机随机安装标识（`installId`）、自定义昵称与本机提交缓存。
- `<dataDir>/userdata/team.sqlite`、`<dataDir>/im/`、`<dataDir>/skills/` 及插件本机数据：仅在使用对应功能时写入。

### 1.2 未发送的本机草稿与清空方式

- **保存范围与桌面落盘**：手动输入或粘贴的未发送正文、待发图片/文件引用、上下文卡片与会话模型选择保存在当前设备本机；在支持桌面草稿落盘的版本中，数据原子写入 `<dataDir>/composer-drafts.json`（权限 `0600`，总额上限 `32 MiB`），用于在当前设备的不同启动之间保留未发内容。若发生读取失败/文件损坏、写入或清空未确认保存，或待发图片导致总额超过 `32 MiB`，界面会弹出持续异常提示（「草稿未能加载」「草稿未保存」「草稿清空未保存」或「部分图片过大暂未保存」）供重试，正常关闭或退出前若尚未确认保存也会弹出确认提示，不会静默覆盖原有草稿。
- **普通未发送内容与语音润色的边界**：手动输入或粘贴的未发送草稿与待发附件，在你主动点击发送前仅留在本机，不会发往任何模型渠道。但若你使用语音听写且处于已登录公司渠道、联网并开启「官方语音润色」（默认开启）状态，本机转写后的文本会在填入输入框前发往公司渠道（`xiaotong-work-team/deepseek-flash`）润色；关闭润色、未登录或断网时则直接填入本机输入框且不发往外部服务（也不会回退个人模型）。
- **清空方式**：直接在对应对话输入框里删除文字并移除待发附件，或删除该草稿对话即可清空（全部草稿清空后会自动移除 `<dataDir>/composer-drafts.json`），**无需删除整个应用数据目录**。

### 1.3 操作系统凭据库与遥测关闭

- **系统凭据库**：企业微信换取的公司模型密钥（`sk-`）与 OIDC 刷新令牌、个人渠道 API Key / OAuth 令牌、远程 IM 凭据统一通过 [im-bridge/src/platform/secrets.ts](../im-bridge/src/platform/secrets.ts) 与 [runtime/secretStore.ts](../runtime/secretStore.ts) 写入操作系统凭据库（macOS 钥匙串 / Windows DPAPI / Linux Secret Service，命名空间 `app.xtwork.model-channels`、`app.xtwork.im-bridge`），不提供明文文件回退。
- **遥测关闭**：桌面端强制设置 `T3CODE_TELEMETRY_ENABLED=false`（[shell/config.go](../shell/config.go)），`preload.js` 返回 `getRelayTelemetryEnabled: () => false`（[shell/preload.js](../shell/preload.js)），服务端 `AnalyticsService` 使用空实现且 OTLP 上报地址置空（[scripts/prepare.mjs](../scripts/prepare.mjs)）。

## 2. 什么时候会向外部发送数据

### 2.1 向模型渠道发送消息与后台刷新

- **公司渠道与企业微信登录**（[runtime/companyAuth.ts](../runtime/companyAuth.ts)、[pi-runtime-and-channel-mix.md](pi-runtime-and-channel-mix.md)）：
  - 仅在你主动点击企业微信 / 小瞳工牌扫码登录时，经 `https://llm-api.sci-it.com/keycloak/realms/sci-it`（OIDC + PKCE，本机回调 `http://localhost:49160/callback`）请求 `openid profile email` 范围以校验 RS256 签名并展示成员姓名、用户名与用户编号。
  - 校验通过后向 `https://llm-api.sci-it.com/api/oauth/exchange/keycloak` 换取个人公司模型密钥并拉取 `/v1/models`。登录成功不保证账号一定有可用模型权限，可用范围由管理员授权决定。
  - 使用公司渠道（`xiaotong-work-team`）发送对话，或在已登录且开启官方语音润色（`xiaotong-work-team/deepseek-flash`）时，相应正文、附件与允许历史会发往 `https://llm-api.sci-it.com`。
  - 退出时会先执行带回读校验的系统凭据库删除，成功后再尽力向认证服务吊销 OIDC `refresh_token`。
- **个人渠道与外部编程智能体**：配置并选用个人 API Key、自定义兼容地址、OAuth 订阅渠道（ChatGPT/Codex、GitHub Copilot、xAI 等）或外部编程智能体 CLI 时，消息、附件与允许上下文直连所选服务商端点，受其条款约束。
- **后台连接与刷新**：已登录的公司渠道或 OAuth 订阅渠道在应用启动、切换渠道或令牌临近过期时，可能在后台刷新可用模型列表或续期令牌。

### 2.2 意见箱、安装标识与可选诊断附件

对应实现见 [feedbackService.ts](../overlay/files/apps/server/src/xtwork/feedbackService.ts)、[feedback-worker/src/worker.ts](../feedback-worker/src/worker.ts) 与 [chat-feedback-and-commands.md](chat-feedback-and-commands.md)。

- **安装标识（`installId`）**：首次使用会在 `<dataDir>/userdata/feedback-profile.json` 生成 32 位随机十六进制 `installId`。打开「设置 → 意见箱」加载列表、刷新、查看详情、提交反馈、回复、上传诊断包或签收时，会向反馈中转服务（默认 `https://feedback.skykale.cn`，可用 `XTWORK_FEEDBACK_API_URL` 覆盖）发送 `X-Xtwork-Install-Id` 请求头；服务端加盐做 `SHA-256` 哈希截断，用于区分「我的反馈」、限流及校验签收权限。
- **公开提交内容**：主动提交的标题、正文、昵称（或公司成员名）、回复、版本/平台信息与截图会写入公开仓库 `oulkurt/Xtwork-v2-feedback`，截图存入对象存储并按 URL 可访问。
- **诊断附件默认关闭且可选**：
  - 手动在意见箱新建反馈时，附带会话诊断默认关闭（`attachSession: false`）。
  - 使用 `/feedback`、`/fd` 或由智能体调用 `app__prepare_feedback` 整理缺陷草稿时，仅在本机内存生成草稿等待审阅，绝不自动上传；确认提交前可随时关闭诊断附件、切换「仅日志 / 含脱敏对话」并展开预览脱敏文件。
  - 上传的脱敏诊断包（gzip ≤ 8 MiB）存于私有路径 `private-diagnostics/<diagnosticId>.json.gz` 并标注 `retentionDays: 30` 元数据。自动脱敏会按规则屏蔽常见密钥与路径，但无法保证覆盖全部自定义敏感文本，提交前请检查预览。

### 2.3 其他启用或触发时的联网能力

- **本地插件**在你批准范围后，可向列出的网站收发数据，或向指定插件共享指定方法的结果。联网权限也可能在插件执行工具和定时任务时使用。打开授权页还要逐次确认。请核对插件来源、网站和模型地址，尤其留意同时申请文件夹与联网的插件。
- **插件配置的模型渠道**首次创建时启用。模型请求会发往授权时列出的站点。宿主将密钥保存在系统凭据库。普通插件存储是明文，插件作者应使用[宿主直接换密钥的接口](plugin-api-v2.md)。停用或卸载插件会停止相应插件服务，保留已经配置的渠道。如需停止使用该渠道或移除凭据，请在「设置 → 模型渠道」停用或删除。

- **离线语音输入与默认开启的官方语音润色**（[offline-voice-input.md](offline-voice-input.md)）：音频转写在本机运行；首次下载语音模型会连接配置镜像（默认 `hf-mirror.com` / `huggingface.co`）。「官方语音润色」默认开启：仅在已登录公司渠道且联网时，将本机转写文本在填入输入框前发往 `https://llm-api.sci-it.com`（`xiaotong-work-team/deepseek-flash`）润色；未登录、断网或超时失败时静默回退为本机原始转写文本（从不回退个人模型）。可在「设置 → 语音」关闭润色，使转写结果完全留在本机。
- **远程 IM、团队频道、外部 MCP 与版本更新**：启用远程 IM（飞书 / 企微 / 微信）、加入或托管团队频道（局域网优先，跨网可经无状态中继 `https://relay.skykale.cn` 或自建中继，中继不写持久化消息存储，见 [team-channels-and-relay.md](team-channels-and-relay.md)）、配置外部 MCP 服务，或启用/触发应用更新检查（[shell/updates.go](../shell/updates.go)）时，客户端会在运行或检查期间与相应服务通信。

## 3. 旧版小瞳 Work 记录主动导入与续聊范围

详见 [legacy-conversation-import.md](legacy-conversation-import.md)。

- **主动触发**：打开软件或设置页不会自动扫描旧版目录；仅在你主动点击「检测本机旧版目录」或「选择旧目录或备份」时才只读扫描 `~/.xiaotong-work`、`~/.xiaotong-work-dev` 或指定备份，确认预览后写入本机「无项目工作区」（默认最低权限 `approval-required`）。通用设置入口跳过旧版日程与笔记库；日程与笔记库仅在「设置 → 插件」另行主动导入。
- **不迁移敏感项**：不迁移旧版后台运行态、模型 API 密钥与 OAuth/账号登录态、旧版定时自动任务本身，以及旧版工作区目录信任与权限。
- **附件与历史渲染隔离**：仅按 `O_NOFOLLOW` 与 SHA-256 校验复制会话目录内附件，不读取消息正文中的外部本地路径，历史 Markdown/HTML 回看时不自动加载外链图片或任意本机媒体。
- **回看与续聊边界**：导入和查阅记录留在本机，未配置模型也可直接看；仅在你主动续聊（或派生、自动起标题、模型工具检索）时，才把旧版 `contextDividers` / `contextLength` 与新版 `/clear` 边界交集内允许的历史发往该对话选定的模型渠道。旧索引或边界缺失/损坏时默认阻断发送旧历史（fail-closed）；如需完全不带旧上下文，可发起「新话题」或新建对话。

## 4. 控制与删除方式

1. **清空未发送草稿**：在对应输入框删掉文字并移除待发附件，或删除该草稿对话（不需要删除整个应用数据目录）。
2. **删除单条对话**：在侧栏会话列表中删除对应对话。
3. **退出企业微信或删除个人渠道**：在「设置 → 模型渠道」操作，先核验删除操作系统凭据库对应条目。
4. **关闭官方语音润色或外部连接**：在「设置 → 语音 / 插件 / MCP / 远程连接」按需关闭。
5. **重置意见箱本机档案或申请删除远端反馈**：在「设置 → 意见箱」修改昵称；退出应用后删除 `<dataDir>/userdata/feedback-profile.json` 可清空本机提交缓存并重置 `installId`；已提交至公开仓库 `oulkurt/Xtwork-v2-feedback` 的条目、截图或未到期诊断包，可附编号或 `diagnosticId` 联系维护者处理。
6. **清理日志或彻底移除本机数据**：可在「设置 → 维护」清理日志与浏览器临时产物；若卸载前希望清除全部本机资料，请先退出应用，删除 `<dataDir>`，并按需在系统钥匙串 / 凭据管理器中删除 `app.xtwork.model-channels` 与 `app.xtwork.im-bridge` 条目。

## 5. 说明范围与限制

- 本文档基于当前客户端代码实测整理，用于如实说明产品数据处理方式，**不构成法律意见或合规认证**。
- 数据经由用户所选功能发往第三方接收方（个人模型服务商、企业身份与模型网关、GitHub、Cloudflare 中转与对象存储、IM 平台、外部 MCP 服务器）后，其服务器端留存与安全实践遵循对方条款，删除本机目录不会自动撤回已发出的数据。
- 诊断包自动脱敏与本地安全护栏按尽力原则实现，无法对绝对零泄漏或所有第三方环节作出绝对承诺；发送敏感内容、截图或诊断包前请先核对预览。
