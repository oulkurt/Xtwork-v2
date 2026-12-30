# 小瞳 Work v2

```sh
node scripts/check-all.mjs
node scripts/build-server.mjs
node scripts/build-desktop.mjs --skip-dmg
open '.build/desktop-dist/darwin-arm64/小瞳 Work v2.app'
```

Set `XTWORK_DATA_DIR` for isolated profiles and `XTWORK_DEV_FALLBACK=1` for local Magpie routing.

开发时请把上游源码改动保存在 `overlay/`。`node scripts/prepare.mjs` 会在重建前检查 `.build/t3code`。如果检测到手改，或旧工作区有改动却没有指纹，请先保存需要的内容。确认可以丢弃后，运行 `node scripts/prepare.mjs --force` 或设置 `XTWORK_FORCE_PREPARE=1` 重新生成。

## 数据与隐私

桌面客户端在 **设置 → 关于 → 隐私政策（查看政策）**（`/settings/privacy`）内置了完整说明，**无需账号、断网也可查阅**。详细路径与细则见 [数据与隐私说明](docs/data-and-privacy.md)。

- **保存在本机的内容**：对话、附件与设置默认存于当前设备应用数据目录（macOS `~/Library/Application Support/Xtwork-v2`、Windows `%AppData%\Xtwork-v2`、Linux `~/.config/Xtwork-v2`，或 `XTWORK_DATA_DIR`），桌面端已关闭内置遥测、匿名使用统计与 OTLP 上报。手动输入或粘贴的未发送草稿、待发附件与会话模型选择保存在当前设备本机，未点击发送前不会发往模型；直接清空输入框与待发附件或删除该草稿对话即可清空，无需删除整个应用资料。API 密钥与登录令牌存于操作系统凭据库（`app.xtwork.model-channels`、`app.xtwork.im-bridge`）。
- **什么时候会发出去**：向所选模型渠道发消息时会把允许范围内的文字和附件发往对应服务；企业微信登录后会核验身份资料（`openid profile email`）与公司模型权限（登录成功不保证一定有可用模型），且已登录的公司渠道或 OAuth 渠道可能在后台刷新模型列表或续期令牌。打开意见箱、刷新、查看详情、提交反馈、回复或签收时会向反馈服务（默认 `https://feedback.skykale.cn`）附带本机随机 `installId`（服务端加盐哈希用于区分「我的反馈」、限流和签收确认），提交的正文与截图公开可见；诊断附件默认关闭且上传前可预览脱敏内容（私有暂存，标注 30 天保留期）。离线语音转写在本机运行；「官方语音润色」默认开启，仅在已登录公司渠道且联网时会将本机转写文本在填入输入框前发往公司渠道润色（关闭后直接填入输入框且留在本机，不回退个人模型）。语音模型下载、远程 IM、团队频道（局域网优先，跨网可选无状态中继）、外部 MCP 与检查更新会在启用或触发时连接对应服务。
- **旧版记录主动导入与续聊**：打开软件或设置不会自动扫描旧版目录；仅在你主动检测或选择备份并确认预览后才导入选中记录与会话内附件，按确认的项目方案同步 Agent 项目工作区或归入「无项目工作区」（默认需批准执行，不迁移旧密钥、登录态与目录信任）。导入与回看留在本机；仅主动续聊时将旧版分隔线与新版 `/clear` 边界交集内允许的历史发往当前选定模型渠道，边界缺失或损坏时默认阻断发送旧历史（fail-closed）。
- **控制与删除**：可在界面删对话、清草稿、退出企业微信/删个人渠道、关闭官方语音润色、清理维护日志，或按需删除 `feedback-profile.json` / 整个 `<dataDir>` 与系统凭据库条目；已发往外部服务或公开意见箱的数据不会因删除本机文件而撤回。完整路径与清理方式见 [docs/data-and-privacy.md](docs/data-and-privacy.md)。

## 许可与第三方归属

- 内置文档工具（`docx`、`pdf`、`pptx`、`xlsx`）源自上游 [`anthropics/skills`](https://github.com/anthropics/skills) 提交 `e4bb5d960d87126ff3b3a8af1a104b7db67560ba`（Apache License 2.0）。桌面交付包仅内置工具指令、脚本与校验 Schema，不预装外部依赖（如 LibreOffice `soffice`、`pandoc`、Poppler、`docx`/`pptxgenjs`、`openpyxl`/`markitdown` 等）；运行时按需检查依赖、缺失时明确提示，未经用户明确允许不全局安装或修改系统。逐文件清单、嵌入标准 Schema 归属与独立比对方法见 [内置文档工具来源与核验说明](docs/document-skills-provenance.md)、[runtime/pi/skills/THIRD_PARTY_NOTICES](runtime/pi/skills/THIRD_PARTY_NOTICES) 与 [OFFICE_SKILLS_PROVENANCE.json](runtime/pi/skills/OFFICE_SKILLS_PROVENANCE.json)。
- [插件 API 2 授权与渠道登录](docs/plugin-api-v2.md) 包含联网、系统浏览器扫码、模型渠道、到期提醒和跨插件服务示例。
- IM Bridge 与 Plugin Host 第三方声明见 [im-bridge/THIRD_PARTY_NOTICES](im-bridge/THIRD_PARTY_NOTICES) 与 [plugin-host/THIRD_PARTY_NOTICES](plugin-host/THIRD_PARTY_NOTICES)；客户端运行时开源组件声明可在应用内 **设置 → 关于 → 开源许可** 离线查看。
