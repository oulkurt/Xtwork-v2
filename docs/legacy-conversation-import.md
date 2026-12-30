# 旧版小瞳 Work 对话导入与续聊

## 概览

新版小瞳 Work v2 支持从旧版小瞳 Work（Electron）的本机数据目录或备份文件夹导入历史普通对话、Agent 会话与旧版 Skill，并在同向导内以 3 个标签页（「对话与项目」/「Skill 同步」/「文件与附件核验」）统一呈现：Agent 会话按旧版 `agent-workspaces.json` 同步项目工作区与原项目名称（支持预览确认、缺失目录重绑/建托管分组/归入无项目，以及已导入用户一键补全归属），旧版 Skill 自动扫描 `agent-workspaces/{slug}/skills/*`、`skills-inactive/*`（支持继承禁用状态）与 `default-skills/*`（默认跳过同名内置技能），文件与附件核验页按原因分组展示附件跳过明细（绝不泄露未授权外部路径）以及 `workspace-files/`、`memory/`、`automations.json`、`mcp.json`、日程与笔记库的核对统计与直达引导。

该功能沿用并扩展了原有的旧版日历与笔记库导入能力，在「设置 → 通用 → 从旧版小瞳 Work 导入」提供对话与 Agent 专用导入入口（显式跳过日程与笔记扫描，避免触发无关 `planning.db` 或笔记库读取），在「设置 → 插件 → 从旧版小瞳 Work 手动导入」保留包含日程与笔记库的完整入口，同时支持在设置搜索框中检索“旧版导入 / 历史对话 / 备份迁移”。

## 支持的数据来源与格式

### 来源目录

仅在用户于本机桌面端主动点击「检测本机旧版目录」或「选择旧目录或备份」时才会扫描本地目录，不会在打开页面时自动读取：

- 默认候选目录：`~/.xiaotong-work`、`~/.xiaotong-work-dev`
- 手动选择的任意本机旧版小瞳 Work 数据目录或备份副本（不支持符号链接作为来源目录）

### 支持的记录形态

1. **普通对话**：`conversations.json` 与 `conversations/{id}.jsonl`
   - 保留显式标题、消息原文与顺序、角色身份、时间戳、Markdown 与代码块、推理思考（`reasoning`）、只读工具记录（`toolActivities`）、错误信息、归档与置顶状态；若旧普通对话缺少索引或标题为空，统一生成不依赖正文的中性标题（`旧版对话 YYYY-MM-DD · <6位稳定短号>`），避免把受限或分隔线前的用户原文泄漏到标题、列表、搜索摘要或链接中，同时保留显式旧标题与新版手动重命名，正文仍可在界面时间线与界面搜索中检索回看。
   - 同时解析用户消息与助手消息（含仅生成图、空文本或正文+生成图）的 `attachments`，统一受限于当前会话附件目录 `attachments/{conversationId}`。
   - 完整保留 `contextDividers` 与 `contextLength`：分隔线之前的历史在用户界面时间线与界面搜索中可完整回看和检索，但在模型侧续聊、切换模型、恢复、派生交接、侧聊、合并回写、运行启动期既有待发/侧聊交接、自动标题生成（含首次起标题、失败重试、在途返回及排队 `/clear` 实际启动后的晚到完成命令）以及模型工具读取/检索（`thread_read`、`thread_search`）时严格执行旧版边界与新版「新话题」（`/clear` `freshContext`）边界的交集过滤（遇有效 `freshContext` 边界即停止向祖先追溯，同时保留计划任务 `scheduledTaskId` 的新会话特例；自动标题亦避免通过 `forkSource.title` 或 `previousTitle` 泄漏旧源或分隔前标题，并在立即或排队换话题实际启动同事务内清理旧挂起标题请求且不覆盖新标题）。当旧索引中 `contextDividers` 或 `contextLength` 字段显式为 `null` 或类型损坏、分隔消息缺失/损坏，或 `conversations.json` 缺失/损坏导致普通对话成为孤立文件而无法确认边界时，均保持原文可回看并可继续发送新消息，同时显式提示且禁止自动向模型交接或通过模型工具读取边界不明的旧历史。索引完好且未设置或为空数组时按正常续聊处理，非迁移线程不受影响。
2. **Agent 会话**：`agent-sessions.json`、`agent-workspaces.json` 与 `agent-sessions/{id}.jsonl`
   - 兼容旧扁平 `AgentMessage` 与 SDK `SDKMessage`（支持 `message.content` 字符串与多形态内容块、`<think>` 标签、内联 Base64 图片、工具调用与工具结果、压缩事件、权限拒绝、错误结果、Pi 用户可见记录）。
   - 保留原始文本首尾缩进与换行；同一轮共享 `message.id` 的递进快照按最后快照与首次出现顺序合并，不跨轮去重相同文本。
   - `isSynthetic`、`parent_tool_use_id`、`isReplay` 与 `tool_result` 不会伪装为人类用户发言或产生重复回复。
   - 读取 `agent-workspaces.json` 中的项目名称、`slug`、`projectRootPath` 与 `projectFilesRootPath`，按 `workspaceId` 聚合生成预览项目分组：同路径已有非 Scratch 项目直接复用（不改标题）；本地目录可用且不与无项目工作区冲突时新建绑定项目；原目录缺失或不可用时支持三选一（重绑本机目录 / 按原名创建独立于 `allScratchRoots` 的托管空分组 / 归入无项目工作区并保留 `原项目:<名称>` 标签）。
   - 保留归档、置顶、星标（标记为标签）及探索分支 / 委派子会话的父子关系（以 `fork` 血缘保留，在侧边栏可见且可搜索）。
   - 仅消费位于旧版 Agent 用户消息开头、符合旧版生成结构的 `<attached_files>` 前缀块，按 macOS/Linux、Windows 盘符、UNC 与相对附件路径识别真实路径分界（兼容文件名中包含 `: ` 的混排场景），解析其中属于本会话的相对附件（`agent-workspaces/{slug}/{sessionId}/attachments/` 或 `attachments/{sessionId}/`）并支持备份目录搬家后重新定位；消息正文中的字面 `<attached_files>` 示例、非路径手写示例以及 Markdown 代码围栏中的示例完整保留原文；外部路径引用仅记录提示，不读取也不向模型透出原始本地路径。

### 异常与不完整数据处理

- 区分原始 JSONL 行数与有效对话数/消息数，长对话采用流式逐行解析与有界单行缓冲，不静默截断。
- 索引缺失或损坏时自动扫描目录内孤立 `.jsonl` 文件并给出诊断提示。
- 索引存在但缺少对应 `.jsonl` 文件时显式提示“没有记录文件，可能为空或未备份”。
- 损坏 JSONL 行、未知 Agent 事件类型、非法消息块与无效时间戳均会显式计数并提示，已损坏记录绝不会伪装为空会话或导入成功。

## 不会迁移的范围与安全边界

为确保账号、密钥与本地工作区安全，以下内容不会迁移，并在预览确认弹窗中向用户明确告知：

- 旧版 Pi 后台进程与运行态
- 旧版模型 API 密钥、OAuth 凭据与账号登录态
- 旧版定时自动任务（`automations.json`）与自定义 MCP 配置（`mcp.json`）（相关历史记录仍作为普通对话只读保留）
- 旧版工作区共享文件（`workspace-files/`）与工作区记忆（`memory/`）不会自动复制，在「文件与附件核验」标签页展示统计供按需手动整理
- 旧版工作区目录信任状态与本地文件夹授权

其它安全约束：

- 所有导入接口（`POST /api/xtwork/legacy-import/{sources,preview,execute,thread-policy}`）仅限已认证的本机桌面客户端访问，且写入入口要求 `orchestration.operate` 权限；`/sources` 支持 `includeCalendarAndVault` 参数，通用设置与首屏旧版入口传入 `false` 以跳过 `inspectElectronSourceDir`（不打开 `planning.db` 也不读笔记库配置，避免仅有日程/笔记时产生空行），插件页传入 `true` 保持按需展示；`/thread-policy` 直接复用 `readLegacyContinuationPolicySnapshot` 只读返回 `{ threadId, isLegacyThread, scope }`，供前端在首次续聊前向用户说明将带入的历史范围并提供「改开新话题」路径；检测与导入旧版 `planning.db` 均遵循零副作用只读（无非空 WAL 时直读 `immutable=1` 不产生 `-shm`/`-wal`，有非空 WAL 时于私有临时目录隔离恢复并清理、保留已提交日程、源变动时提示关闭旧版重试，损坏或不可读数据库显式报错而不伪装为 0 条），旧版笔记库统一以“连接已有文件夹（不复制）+ 首次只读 + 弹窗核对完整路径”执行，不沿用备份写权限，对手动备份指向外部目录的 `vault.json` 路径不自动信任。
- 预览阶段完全只读，不创建目标工作区也不建账本表；预览指纹同时绑定来源快照、筛选范围与目标会话的计划动作；执行前若源内容或目标对话状态发生变化（例如另一窗口已有续聊）则立即拒绝写入并引导刷新预览（单项重试仅校验待重试会话的目标状态，不会因前次已成功会话的状态变化而失效）；原地追加与首次续聊交接在 SQLite 写事务内通过账本版本核对（`content_hash`、`min_continuation_ordinal`、`status` 与运行数）严格互斥，若续聊准备期间另一窗口提交了收紧边界的原地追加，事件落盘将回滚命令回执并由编排器按最新边界重试（重试耗尽则 fail-closed 并向界面返回可读中文提示「旧版对话正在更新，这条消息还没发出。请稍后重试。」），避免 check-then-act 泄漏旧历史。
- 所有新导入与补全归属线程默认运行模式仍固定为最低权限 `approval-required`，绝不沿用旧版目录信任状态或提升为全权限，也不改动已存在线程的权限、消息或续聊边界；目标项目路径严格拦截符号链接与 `allScratchRoots` 冲突路径，项目同步计划纳入预览指纹防漂移。前端展示层仅依据可靠的 `isScratch` 工作区元数据与默认占位标题在中文界面显示「无项目工作区」（侧栏、窗口标题、已归档分组与设置项一致，同时修复已归档时间行中文渲染），保持英文界面「No project」及用户手动命名为 `No project` 的真实项目不受影响（若远端/离线环境的 `serverConfig` 尚未加载导致无法确认 `isScratch`，则按安全原则回退显示原项目标题）。
- 未配置模型渠道时仍可完整导入与查阅历史记录，不会自动向任何渠道发起网络请求；历史工具调用与思考仅作只读展示，不会重新执行。导入历史行仅自动加载已安全复制到新版附件目录的原生附件，不会在回看 Markdown/HTML 时自动通过 `media-file` 读取旧路径或本机外部图片/音视频，也不会自动加载外链图片、`<picture>` 主题源或站点图标（原文 Markdown 仍可查看与复制，且不影响新增消息的正规媒体预览）。
- 附件在写入前按 `O_NOFOLLOW` 单次读取并校验 SHA-256，内容直接落盘且使用内容指纹参与目标标识生成，避免覆盖已被其他对话使用的旧附件或重放过期内容；预览时可读的健康附件若在执行期读取或写入失败（如目标目录不可写、磁盘空间不足或多附件后一项失败），该会话按原子事务回滚并清理本次已写文件，明确标记为失败可重试（不泄露动态异常路径或正文），不会落账为已导入而造成永久丢图；若进程在落盘后、数据库提交前被强杀，已落盘的确定性内容指纹附件文件在重试时可直接原样复用，因此无需引入高风险的目录级清理；源目录原本缺失、越界或超限的附件仍保留消息正文与提示。

## 重入、追加与分歧处理规则

- **完全相同与跨备份去重**：命中已有内容指纹，或消息序列相同且按实际起始消息比较上下文边界完全一致（如仅标题变化）时直接跳过（`skipped_existing`）；较短历史快照仅当已有线程的续聊边界不比该快照更宽松时才跳过，避免把更严格上下文限制的短快照静默放宽，跨备份来回切换不会重复导入。
- **已导入用户项目归属补全（`assign_project` / `project_assigned`）**：对已导入且仍位于「无项目工作区」的旧版 Agent 会话，若预览确认了有效的非 Scratch 目标项目且线程无未完成运行，支持仅安全回填 `projectId` 并落账（不重写消息、不改动 `min_continuation_ordinal` / `content_hash` / `runtimeMode` / `worktreePath`，绝不覆盖用户已手动移出无项目工作区的线程，也不在用户显式选择「归入无项目」后重复提示）。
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
- 上游最小补丁：`overlay/patches/075-xtwork-legacy-conversations.patch`（`ProjectionStore`、`EventSink`、`Orchestrator`、`ContextHandoffService`、`ProviderTurnStartService`、`ThreadTitleRegenerationService`、`ThreadSearch`、`OrchestratorMcpService`、`runtimeLayer`、`server`、`TimelineAssistantRows`、`TimelineUserMessageRow`、`TimelineWorkEntryRow`、`TimelineWorkGroupRows`、`ChatMarkdown`、`SettingsPanels`、`settingsSearch`、`ArchivedThreadsPanel`、`appInit`、`sidebarProjectGrouping`、`useSidebarProjectGroups`、`useSettingsProjectGroups`、`CommandPaletteLookups`、`projectGrouping`、`zh.json`、`tsconfig.effect.json`）
