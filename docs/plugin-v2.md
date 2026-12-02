# 插件 v2 运行时与管理界面

插件 v2 使用统一目录格式（`plugin.json`）与功能/外观双轨执行，已完成 M2 插件运行时、`POST /api/xtwork/plugins/context/suggest` 推荐端点、宿主主题 Token 注入同步、`/settings/plugins` 管理页与 `PD-01` 契约冻结。完整冻结规范见 [v2 插件契约（PD-01）](plugin-contract-v2.md)。

## `api: 2` 清单与双轨模型

`plugin-host/protocol/v2/plugin-manifest.schema.json` 以 `kind` 作为强判别键：

- **`kind: "functional"`**：声明 `worker`、`capabilities`（`storage`、`agent.tools`、`notify`、`schedule`、`usage.read`、`fs.folder`、`context`）及 `contributes`（`tools`、`views`、`contextKinds`）。
  - `contributes.tools[]` 支持 `confirm`、`readOnly` 与 `surface: "chip"`（写入类工具在对话时间线显示结构化回执）。
  - `contributes.contextKinds[]` 声明 `kind`、`label` 与 `mentionable`，用于 `@` 上下文检索与引用。
- **`kind: "appearance"`**：禁止 `worker`、功能能力与工具/视图贡献，只允许静态 `contributes.theme`（`id` 与最多 64 个合法 token）。外观插件不启动 worker、不创建 iframe、不执行 JavaScript 或任意 CSS。

## Go 插件宿主（`plugin-host/`）

### 注册表与权限再确认（`registry.go`、`host.go`）

- **持久化注册表**：`<dataDir>/registry.json` 记录各插件的 `pluginId`、`source`、`sourceDir`、`enabled`、`revision`、`grantedCapabilities` 与 `folderPath`。
- **默认启用策略**：内置功能插件预授予除 `fs.folder` 外的声明能力；声明 `fs.folder` 的插件（如 `obsidian`）在未选定目录前保持停用与未授予 `fs.folder`。本地插件默认不预授任何能力。
- **能力再确认**：`plugins.setEnabled` / `plugins.install` 校验 `grantedCapabilities` 与当前清单能力的差集（`pendingCapabilities`）。存在未授予能力时返回 `capabilities_changed`（HTTP 409）并在错误详情携带 `pendingCapabilities`，须显式传入 `approveCapabilities: true` 才会启用。

### 宿主能力与生命周期

| 模块 | 实现文件 | 行为与约束 |
|---|---|---|
| 目录沙箱 | `plugin-host/folder.go` | 使用 `os.OpenRoot` 约束在授权目录内并拒绝符号链接逃逸；单文件读写上限 256 KiB；`write` 必须带 `approved: true` 与 `expectedSha256` 条件校验，冲突返回 `{ written: false, currentSha256, path }` |
| 定时回调 | `plugin-host/schedule.go` | 状态持久化在 `<dataDir>/<id>/schedules.json`（每插件最多 256 条）；支持 IANA 时区 `daily` / `weekly` / `monthly` 重复周期，重启后补发最近 7 天内错过的任务 |
| 系统通知 | `plugin-host/notify.go`、`shell/notifications.go` | 按每分钟 10 条滑动窗口限流（超限返回 `quota_exceeded`），发射 `server.notify` 事件；`shell/notifications.go` 后台 SSE 监听 `/api/xtwork/plugins/events` 的 `plugin.notify` 帧，按通知 `id` LRU 去重（1024 条）后调用 `mygo.NewNotification` 投递系统通知 |
| 视图资源 | `plugin-host/host.go` | `views.asset` 通过 `os.OpenRoot` 读取插件 `ui/` 目录下静态资源，阻止目录逃逸与符号链接，返回 `contentType` 与 `bodyBase64` |
| 上下文桥 | `plugin-host/host.go` | 提供 `context.search`、`context.resolve` 与 `context.suggest`；支持对声明 `context` 能力与 `contextKinds` 的已启用插件按 `kind` / `pluginId` 检索和解析 |
| 本地生命周期 | `plugin-host/registry.go`、`host.go` | `plugins.install` / `plugins.reload` 先拷贝并校验到 `installed/.staging-*`，通过后原子替换目标目录（`swapDirectoryAtomic` + `.backup-*` 回滚），启动时清理遗留 `.staging-*` / `.backup-*`；`plugins.uninstall` 支持 `deleteData` 且禁止卸载内置插件 |
| 审计日志 | `plugin-host/audit.go` | 记录工具调用、上下文解析、通知等事件至 `<dataDir>/audit.jsonl`（单文件 1 MiB 压缩轮转，内存保留最近 1000 条），通过 `plugins.audit` 查询（最多 500 条） |
| 进程监管 | `plugin-host/host.go` | worker 按需启动并在空闲 5 分钟后自动回收（`defaultIdleTimeout`）；10 分钟内连续崩溃 5 次触发熔断并标记为 `failed`（禁用或重载后重置计数） |

## 服务端插件桥与隔离（`overlay/files/apps/server/src/`）

- **进程与事件桥（`XtworkPluginHost.ts`）**：通过 stdio JSONL 监管 `plugin-host`，转发 `server.notify`、`server.viewsNotify`、`server.snapshotChanged` 异步事件。
- **会话 MCP 桥（`XtworkPluginMcp.ts`）**：
  - 内置只读时间工具 `app__current_time`，返回本机当前日期、时间、星期、IANA 时区与 UTC 偏移。
  - 动态同步已启用工具列表并发送 `notifications/tools/list_changed`，配合 `visibilityLayer` 隐藏已停用或未加载插件的工具。
  - 声明 `confirm: true` 或触发受保护规则的工具调用在执行前挂起等待批准：桌面对话走 `XtworkPluginApprovals`（180 秒超时，前端 `PluginApprovalBanner` 审批）；IM 或受保护线程走 `XtworkIm.approvals.require`。
- **IM/受保护线程隔离（`XtworkImMcp.ts`）**：`imToolAllowed` 执行 fail-closed 策略，受保护线程仅允许 `im__*`（列表时隐藏 `im__native_policy`）、`app__current_time` 与 `todo__*`；`calendar__*` 与 `obsidian__*` 在 IM/受保护线程中不可见且禁止调用。
- **HTTP 控制面与 SSE（`XtworkPluginService.ts`）**：
  - 保留向后兼容路由 `/api/xtwork/todo`（`GET`/`POST`/`PATCH`/`DELETE`）。
  - 挂载 `/api/xtwork/plugins`、`POST /api/xtwork/plugins/install`、`GET /api/xtwork/plugins/context/search`、`POST /api/xtwork/plugins/context/resolve`、`POST /api/xtwork/plugins/context/suggest`、`GET /api/xtwork/plugins/approvals`、`POST /api/xtwork/plugins/approvals/:id/decide`、`GET /api/xtwork/plugins/audit`、`GET /api/xtwork/plugins/events`（SSE，25 秒心跳）、`POST /api/xtwork/plugins/:id/enable`、`POST /api/xtwork/plugins/:id/folder`、`POST /api/xtwork/plugins/:id/reload`、`POST /api/xtwork/plugins/:id/view-call`、`GET /api/xtwork/plugins/:id/view/:viewId`、`DELETE /api/xtwork/plugins/:id`。
  - 视图 HTML 响应强制携带严格 CSP（`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'`）；写接口与上下文解析要求 `desktop-bootstrap` 会话主体及操作权限。

## Web UI 与 `/settings/plugins`（`overlay/files/apps/web/src/`）

- **视图与槽位**：`PluginSidebarSlots` 动态展示所有已启用且含 `panel` 视图的插件入口并挂载 `PluginModalHost`（基于 `AppRouteModal` 单活跃模态承载）；`PluginViewFrame` 在不透明源 iframe 中挂载插件视图，挂载前通过 `withInitialHostTheme` 预注入当前宿主 `data-theme` 与 CSS Design Tokens（避免切深色/浅色模式首帧与 140ms 过渡期出现对比度瞬时失真），通过 `xtwork:plugin-view` `postMessage` 协议响应视图发起的 `hello`、`call`、`pickFolder` 请求，并在主题变更或收到 `xtwork:plugin-views-notify` 事件时向视图推送 `{ theme, tokens }`、`applyHostTokens` 更新与 `{ type: "notify" }` 刷新信号。
- **对话回执与审批**：`PluginActionReceipt` 统一渲染 `todo__create`、`calendar__create` 与 `obsidian__write` 的结构化回执，支持跳转对应面板及条件撤销（仅在记录未被修改时删除）；`PluginApprovalBanner` 在桌面对话底部内联展示 `XtworkPluginApprovals` 待审批请求并提交批准或拒绝。
- **上下文引用与主题同步**：`XtworkPluginService` 暴露 `/api/xtwork/plugins/context/search`、`resolve` 与 `suggest` 三个上下文端点；`usePluginMentions` + `pluginContext` + `PluginContextChip` 将所有已启用插件的 `@` 候选项接入输入框，解析载荷执行单条 8,000 字符（`MAX_PLUGIN_CONTEXT_ITEM_CHARS`）与单消息合计 24,000 字符（`MAX_PLUGIN_CONTEXT_TOTAL_CHARS`）预算截断；`PluginRuntimeSync` 监听 `/api/xtwork/plugins/events` SSE 并在启用/停用外观插件时实时调用 `applyAppearancePluginTheme` 同步主题层与上下文类型。
- **插件设置页（`routes/_chat.settings.plugins.tsx`、`XtworkPluginsSettings.tsx`）**：提供纯中文无残余英文 slop 的功能插件开关、权限再确认弹窗（展示 `pendingCapabilities`）、文件夹权限选择器与云端模型出站隐私说明、外观插件色板预览与开关、近期调用审计记录，以及开发者模式下的本地插件安装/重载/卸载（含可选「同时删除插件数据」）。

## 验证状态

本分支已完成以下自动化验证与 macOS `.app` 实包界面/宿主端到端验证（Windows 打包环境真机人工验收按平台交付另行执行）：

```sh
cd plugin-host
go vet ./...
go test -race ./...
```

```sh
cd shell
go test ./...
```

服务端与 Web 单元/浏览器测试位于 `overlay/files/apps/server/src/mcp/XtworkPlugin*.test.ts`、`overlay/files/apps/server/src/im/XtworkImMcp.test.ts` 与 `overlay/files/apps/web/src/components/plugins/*.test.ts(x)` / `XtworkPluginsSettings.browser.test.tsx`，由 `scripts/prepare.mjs` 叠加至 `.build/t3code/` 后运行。

Web 单元项目的 `reactCompilerCoverage.test.ts` 会直接编译插件审批提示、侧栏槽位和设置页源码。修改这三处时，同时运行现有插件浏览器测试，核对审批提交、面板打开和设置请求结束后的界面状态。

并发与权限边界形式化验证位于 [`.agents/skills/verify-plugin-host-formal/SKILL.md`](../.agents/skills/verify-plugin-host-formal/SKILL.md)（TLA+ 规约 [`.agents/skills/verify-plugin-host-formal/spec/PluginHostLifecycle.tla`](../.agents/skills/verify-plugin-host-formal/spec/PluginHostLifecycle.tla) 与脚本 [`.agents/skills/verify-plugin-host-formal/scripts/check-plugin-host.mjs`](../.agents/skills/verify-plugin-host-formal/scripts/check-plugin-host.mjs)）。在 `4969f0c4cc0d0596106231698f2a79efcf988df5` 与 `01c5f0ca67fd2febbcb86d259dcfc6ababa06321` 修复 `plugin-host/host.go` 卸载与重载锁间隙、将重载后的 revision schema 重校验移出 `h.mu`（仅保留 `p.opMu`）并补齐通道栅栏同步的并发回归测试（`TestConcurrentInvokeAndUninstall`、`TestConcurrentReloadAndUninstall`、`TestConcurrentUnapprovedInvokeAndConfirmReload`、`TestConcurrentSetEnabledAndSetFolderBehindUninstall`）后，此前定位出的 3 类 TOCTOU 并发缺陷（`NoInvokeAfterUninstall`、`NoReloadResurrectionAfterUninstall`、`NoUnconfirmedToolExecution`）均已消除，全部 7 条形式化性质成立且 `go test -race ./...` 通过。
