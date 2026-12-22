# 日程与 Obsidian 笔记第一方模块

小瞳 Work v2 将内置的 **日程（Calendar）** 与 **Obsidian 笔记（Vault）** 升级为第一方内置模块，功能与 Electron 版小瞳 Work 保持一致，同时移除原版的 Pandoc Word/PDF 导出与 `.docx` 模板管理功能。原有 `plugins/todo` 待办插件与第三方 `api: 2` 插件沙箱保持严格隔离不变。

## 架构分层

1. **服务端存储与运行时（`overlay/files/apps/server/src/xtwork/`）**
   - `planningStore.ts`：基于 Node 内置 `node:sqlite`（WAL + 外键约束）持久化 `<stateDir>/xtwork/planning.db`，在兼容 Electron 版 Schema v9 的基础上升级至 Schema v10，包含日程事件、日程分组、标签、常驻提醒、macOS EventKit 受管同步配置、外部系统日历连接、事务性 Outbox、目标切换 Cleanup 队列、三路冲突账本，以及仅保存操作标识与参数哈希的 `calendar_event_operation_keys` 幂等映射表（外键 `ON DELETE CASCADE`，删除日程时自动级联清理，不留存事件正文副本）。
   - `planningReminderScheduler.ts`：每 30 秒扫描到期提醒，通过现有 `/api/xtwork/plugins/events` SSE 推送 `planning.reminderDue`、`planning.changed` 及桌面系统通知 `plugin.notify`。
   - `planningSyncCoordinator.ts` 与 `planningNativeSyncClient.ts`：串行执行受管日历双向回流、外部日历有界时间窗导入、按 locator 精确删除检查与指数退避重试。
   - `vaultService.ts`、`vaultFileKind.ts`、`vaultWatcher.ts`：管理 `<stateDir>/xtwork/vault-config.json` 与默认自建 Vault（`<stateDir>/xtwork/vault`），支持 Obsidian 注册表自动发现、独立配额（5000 笔记 / 2000 图片 / 1000 文件夹 / 最大深度 16）、逐段软链接拦截、SHA-256 乐观锁原子写入、图片魔数校验（粘贴上限 10 MB，拖拽导入上限 20 MB）、全文搜索、递归目录监听及防抖刷新。
   - `electronImporter.ts`：提供手动按需检测与幂等导入 Electron 版 `planning.db`（日程、分组、标签与提醒，筛去已连接的系统日历条目）与 `vault.json`，只读访问旧版文件且不自动静默迁移。对无非空 `-wal`/`-journal` 的已关闭数据库采用 `file://...?immutable=1` 只读打开，不在源目录创建 `-shm`/`-wal` 旁文件；存在非空 WAL/journal 时将必要文件以 `O_NOFOLLOW` 分块暂存至独立私有临时目录并在 `finally` 立即清理，保留 WAL 中已提交日程且不留副本；读取前后校验源文件快照，检测或导入期间发现源变动或占用时提示关闭旧版小瞳 Work 后重试；经 `PRAGMA quick_check` 与核心表校验，损坏、不可读、符号链接或缺失 `calendar_events` 的数据库显式报错而非伪装为 0 条或空成功，仅对确实缺失的可选旧表与旧列做兼容。旧版笔记库连接绝不沿用 `vault.json` 的 `allowAgentWrites: true`，首次按只读重新连接且需在新版插件设置手动开启写入；重复导入同一已授权笔记库时保留本机既有配置不做改写；服务层强制校验用户确认的 `expectedRootPath` 并拒绝自动信任非默认备份指向外部目录的 `vault.json` 路径，界面直接沿用服务端判定展示真实路径与简洁确认弹层。
   - `planningVaultRoutes.ts`、`planningVaultMcp.ts` 与 `XtworkPluginMcp.ts`：暴露 Bearer 鉴权的 `/api/xtwork/calendar/*`、`/api/xtwork/vault/*` 路由（含原始二进制图片流与上传）以及 19 个日程 MCP 工具与 8 个 Obsidian MCP 工具。`XtworkPluginMcp.ts` 在单一 JSON 出口通过标准 `JSON.stringify` / `JSON.parse` 构造同源的 `content[0].text` 与 `structuredContent`，确保经 MCP HTTP/JSON-RPC 编码时不会因 `undefined` 属性触发 `Expected JSON value`；同时将既有 `requestOperationKey` 与 `AbortSignal` 透传给第一方 `calendar__create`，使同一会话同一请求 ID 的并发或重试安全返回原事件、同键异参报错拒绝、不同请求的同名同时间日程正常新建，不靠标题+时间去重，也不绕过既有审批与权限拦截。IM 线程继续保持 fail-closed，不暴露 `calendar__` 或 `obsidian__` 工具。

2. **macOS 原生 EventKit 桥接（`shell/`）**
   - `shell/native/eventkit_darwin.m` 由 `scripts/build-desktop.mjs` 以 `-mmacosx-version-min=13.5 -Werror=unguarded-availability-new -install_name @loader_path/libxtwork-eventkit.dylib` 编译为 `Contents/Resources/eventkit/libxtwork-eventkit.dylib`，运行时通过 `@available(macOS 14.0, *)` 同时兼容 macOS 13.5 与 macOS 14+ 权限接口，并在打包 `Info.plist` 中声明 `NSCalendarsUsageDescription`、`NSCalendarsFullAccessUsageDescription`、`NSRemindersUsageDescription` 与 `NSRemindersFullAccessUsageDescription`。
   - `shell/eventkit_darwin.go` 通过 `purego` 在主 `.app` 进程内加载动态库，并经由 `shell/eventkit_bridge.go` 的本地回环 Bearer 鉴权 HTTP 桥接暴露给 Node 后端，同时转发 `EKEventStoreChangedNotification` 变更通知；桥接地址与随机令牌通过独立管道文件描述符（`XTWORK_SHELL_EVENTKIT_FD`）在启动时一次性移交并立即关闭，不写入后端子进程环境变量。非 macOS 平台通过 `shell/eventkit_other.go` 返回不支持状态，前端自动隐藏系统日历同步控件。

3. **桌面端第一方视图（`overlay/files/apps/web/src/components/`）**
   - `planning/CalendarWorkspace.tsx`：周 24 小时时间格与月视图切换、多栏并发日程排布、15 分钟粒度拖拽新建/移动/底部调时、右侧浮动详情面板（`expectedUpdatedAt` 并发冲突提示与重载、分组、标签、多提醒、备注、可选关联待办 ID）及 macOS EventKit 同步弹窗。
   - `planning/PlanningReminderRail.tsx`：挂载在应用全局的常驻到期提醒条，支持确认关闭、推迟（5/10/30/60 分钟）与一键跳转对应日程。
   - `vault/VaultView.tsx`、`vault/VaultLiveMarkdownEditor.tsx`、`vault/vaultCm6Preview.ts` 与 `vault/vaultDocumentController.ts`：支持默认自建 Vault 与已发现 Obsidian Vault 切换、Vault 级 `allowAgentWrites` 开关（默认关闭）、折叠目录树、全文搜索、外部图片拖拽导入与侧栏图片拖入编辑区。Markdown 编辑器采用基于独立打包子包 `vault-editor/`（CodeMirror 6 与 Lezer GFM，构建产物由 `scripts/prepare.mjs` 同步至 `apps/web/src/components/vault/vendor/`，不改动上游 `pnpm-lock.yaml`）的单源缓冲区实时预览引擎：同一 `EditorView` 实例通过 `Compartment` 原地切换实时预览与源码模式（快捷键 `Cmd/Ctrl+E`），保留光标、选区与撤销栈，并保持 CRLF 与未触碰 Markdown 行逐字节无损。内置平铺 YAML 属性栏（复杂嵌套 YAML 保持原始文本）、活动行语法显现与中文 IME 组合态保护、可点击任务复选框、交互式 GFM 表格、代码块语言标识与复制、KaTeX 行内与块级公式（经 `DOMPurify` 清洗）、可点击与 `Alt+Click` 编辑的 `[[双链]]`、鉴权 Vault 图片内联加载与剪贴板粘贴、实时高亮页内查找（`Cmd+F`）、选中文本“引用到对话”，以及基于 `VaultDocumentController` 的串行 SHA-256 乐观锁保存与外部变更冲突检测。
   - `plugins/PluginRuntimeSync.tsx`、`plugins/PluginSidebarSlots.tsx` 与 `settings/XtworkPluginsSettings.tsx`：拦截 `calendar` 与 `obsidian` 面板渲染至第一方组件，并在设置页提供 Vault 写入权限开关与“从 Electron 旧版手动导入”入口。

## 界面预览

![日程周视图与右侧详情面板](screenshots/calendar-obsidian/calendar-panel-light.png)

![Obsidian 笔记工作区（浅色实时预览）](screenshots/calendar-obsidian/obsidian-panel-light.png)

![Obsidian 笔记工作区（深色实时预览）](screenshots/calendar-obsidian/obsidian-panel-dark.png)

![插件设置与旧版手动导入](screenshots/calendar-obsidian/plugins-settings-light.png)

## 权限与安全边界

- **Obsidian Agent 写入默认关闭**：`allowAgentWrites` 默认为 `false`，关闭状态下 Agent 可执行 `obsidian__list`、`obsidian__search`、`obsidian__read`，所有写删工具返回明确提示；开启后写入与重命名受 `expectedSha256` 保护，`obsidian__delete` 额外触发桌面端确认。
- **日程删除分层策略**：遵循 Electron 版 `planning-permission-policy`，自动任务与协作子会话禁止删除或修改已连接系统项目；主会话中删除分组、标签、提醒及外部系统日历项需经桌面审批确认，只读系统日历一律拒绝写入或删除。
- **插件沙箱不变**：`PluginViewFrame.tsx` 仍严格保持无 `allow-same-origin` / `allow-top-navigation`，`XtworkPluginService.ts` 保留严格 `VIEW_CSP`，`plugins/todo` 保持独立运行不受影响。
