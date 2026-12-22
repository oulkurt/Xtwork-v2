# 旧版小瞳 Work 对话导入与续聊

## 概览

新版小瞳 Work v2 支持从旧版小瞳 Work（Electron）的本机数据目录或备份文件夹导入历史普通对话与 Agent 会话，并在新版「无项目工作区」中找回、搜索、持久保存与接着聊。

该功能沿用并扩展了原有的旧版日历与笔记库导入能力，在「设置 → 通用 → 从旧版小瞳 Work 导入」与「设置 → 插件 → 从旧版小瞳 Work 手动导入」均提供统一入口，同时支持在设置搜索框中检索“旧版导入 / 历史对话 / 备份迁移”。

## 支持的数据来源与格式

### 来源目录

仅在用户于本机桌面端主动点击「检测本机旧版目录」或「选择旧目录或备份」时才会扫描本地目录，不会在打开页面时自动读取：

- 默认候选目录：`~/.xiaotong-work`、`~/.xiaotong-work-dev`
- 手动选择的任意本机旧版小瞳 Work 数据目录或备份副本（不支持符号链接作为来源目录）

### 支持的记录形态

1. **普通对话**：`conversations.json` 与 `conversations/{id}.jsonl`
   - 保留标题、消息原文与顺序、角色身份、时间戳、Markdown 与代码块、推理思考（`reasoning`）、只读工具记录（`toolActivities`）、错误信息、归档与置顶状态。
   - 同时解析用户消息与助手消息（含仅生成图、空文本或正文+生成图）的 `attachments`，统一受限于当前会话附件目录 `attachments/{conversationId}`。
   - 完整保留 `contextDividers` 与 `contextLength`：分隔线之前的历史在时间线中可完整回看，但在续聊、切换模型、恢复或派生交接时严格过滤（重复 ID 按最后一次出现定位），不会重新发送给模型。当旧索引中 `contextDividers` 字段损坏（非数组或含空/非法元素）、分隔消息缺失/损坏，或 `conversations.json` 缺失/损坏导致普通对话成为孤立文件而无法确认边界时，均保持原文可回看并可继续发送新消息，同时显式提示且禁止自动向模型交接边界不明的旧历史。索引完好且未设置或为空数组时按正常续聊处理。
2. **Agent 会话**：`agent-sessions.json`、`agent-workspaces.json` 与 `agent-sessions/{id}.jsonl`
   - 兼容旧扁平 `AgentMessage` 与 SDK `SDKMessage`（支持 `message.content` 字符串与多形态内容块、`<think>` 标签、内联 Base64 图片、工具调用与工具结果、压缩事件、权限拒绝、错误结果、Pi 用户可见记录）。
   - 保留原始文本首尾缩进与换行；同一轮共享 `message.id` 的递进快照按最后快照与首次出现顺序合并，不跨轮去重相同文本。
   - `isSynthetic`、`parent_tool_use_id`、`isReplay` 与 `tool_result` 不会伪装为人类用户发言或产生重复回复。
   - 保留归档、置顶、星标（标记为标签）及探索分支 / 委派子会话的父子关系（以 `fork` 血缘保留，在侧边栏可见且可搜索）。
   - 解析 `<attached_files>` 中属于本会话的相对附件（`agent-workspaces/{slug}/{sessionId}/attachments/` 或 `attachments/{sessionId}/`），支持备份目录搬家后重新定位；自动拒绝指向外部目录或符号链接的附件，并保留消息正文。

### 异常与不完整数据处理

- 区分原始 JSONL 行数与有效对话数/消息数，长对话采用流式逐行解析与有界单行缓冲，不静默截断。
- 索引缺失或损坏时自动扫描目录内孤立 `.jsonl` 文件并给出诊断提示。
- 索引存在但缺少对应 `.jsonl` 文件时显式提示“没有记录文件，可能为空或未备份”。
- 损坏 JSONL 行、未知 Agent 事件类型、非法消息块与无效时间戳均会显式计数并提示，已损坏记录绝不会伪装为空会话或导入成功。

## 不会迁移的范围与安全边界

为确保账号、密钥与本地工作区安全，以下内容不会迁移，并在预览确认弹窗中向用户明确告知：

- 旧版 Pi 后台进程与运行态
- 旧版模型 API 密钥、OAuth 凭据与账号登录态
- 旧版定时自动任务本身（相关历史记录仍作为普通对话只读保留）
- 旧版工作区目录信任状态与本地文件夹授权

其它安全约束：

- 所有导入接口（`POST /api/xtwork/legacy-import/{sources,preview,execute}`）仅限已认证的本机桌面客户端访问，且写入入口要求 `orchestration.operate` 权限。
- 预览阶段完全只读，不创建目标工作区也不建账本表；执行导入前必须校验与预览一致的来源、筛选选项和内容指纹（含附件 SHA-256），发现变动立即拒绝写入并引导刷新预览。
- 所有新导入线程统一归入新版「无项目工作区（No project）」，且默认运行模式固定为最低权限 `approval-required`，绝不沿用旧权限或提升为全权限，也不改动已存在线程的权限或全局设置。
- 未配置模型渠道时仍可完整导入与查阅历史记录，不会自动向任何渠道发起网络请求；历史工具调用与思考仅作只读展示，不会重新执行，也不会加载远程图片链接。
- 附件在写入前按 `O_NOFOLLOW` 单次读取并校验 SHA-256，内容直接落盘且使用内容指纹参与目标标识生成，避免覆盖已被其他对话使用的旧附件或重放过期内容。

## 重入、追加与分歧处理规则

- **完全相同**：命中已有内容指纹或历史已包含版本时直接跳过（`skipped_existing`），跨备份来回切换不会重复导入。
- **可证明纯追加**：同源对话在新版尚无续聊运行记录、且新内容严格是既有记录的前缀扩展时，仅追加新增消息与附件，不覆盖新版中的重命名、归档、标签、模型或权限设置，对账仅计入实际新增数量。
- **修复、改写或已有续聊**：当中间坏行被修复、缺失附件被补回或同路径附件字节变化、旧内容改写，或新版该对话已有续聊记录时，自动以独立补充副本（`import_as_copy`）导入并保留原有对话，确保数据不丢失且互不破坏。
- **单会话原子性与续聊 fail-closed**：单个会话的 `EventSinkV2` 写入与导入账本提交在同一个 SQLite 事务中完成；若旧版导入线程的账本记录缺失、未完成或读取出错，所有续聊/切换模型/恢复/派生路径均采用 fail-closed 策略阻止向模型发送旧历史，而非迁移线程不受任何影响。

## 涉及代码位置

- 后端安全校验与流式读取：`overlay/files/apps/server/src/xtwork/legacySourceSecurity.ts`
- 后端旧版格式解析器：`overlay/files/apps/server/src/xtwork/legacyConversationParser.ts`
- 后端导入服务与账本管理：`overlay/files/apps/server/src/xtwork/legacyConversationImporter.ts`
- 后端续聊上下文过滤策略：`overlay/files/apps/server/src/xtwork/legacyContinuationFilter.ts`
- 后端 HTTP 路由：`overlay/files/apps/server/src/xtwork/legacyImportRoutes.ts`
- 前端客户端与设置页：`overlay/files/apps/web/src/components/settings/legacyImportClient.ts`、`XtworkLegacyImportSection.tsx`、`XtworkPluginsSettings.tsx`
- 上游最小补丁：`overlay/patches/075-xtwork-legacy-conversations.patch`（`ProjectionStore`、`Orchestrator`、`ContextHandoffService`、`ProviderTurnStartService`、`ThreadTitleRegenerationService`、`runtimeLayer`、`server`、`TimelineAssistantRows`、`SettingsPanels`、`settingsSearch`、`tsconfig.effect.json`）
