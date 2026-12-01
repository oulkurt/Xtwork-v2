# 工具型插件与内置插件工具

插件通过 `plugin.json` 的 `contributes.tools` 声明工具与输入 JSON Schema，申请 `agent.tools`（如涉及文件夹或上下文则补充 `fs.folder`、`context`），并在 worker 中导出 `tools` 对象。Go 宿主（`plugin-host/`）校验清单后按需启动 moejs worker，T3 经 `XtworkPluginMcp.ts` 将已启用插件的工具动态注册到 MCP。工具名为 `<plugin-id>__<tool-name>`，插件 ID 中的连字符替换为下划线。

## 内置插件工具范围

### 待办（`todo`）

- `todo__create`：创建待办，支持 `title`、`notes`、`group`、`due`（本地日期）、`time`、`priority` 与可选 `reminderAt`（ISO 8601 带偏移时间戳）；写入提醒时调用宿主 `schedule` 能力调度到期通知。
- `todo__list`：按 `all`、`today`、`week`、`done` 或 `overdue` 筛选，支持分组、关键词查询、`offset`/`limit` 分页及按 `id` 精确读取；默认压缩长备注，`fullNotes: true` 返回完整正文。
- `todo__update`：按 `id` 修改已有待办字段（包含设置或清空 `reminderAt` 并同步更新/取消提醒）。
- `todo__complete`：标记完成或重新打开待办（完成时取消未触发提醒）。
- `todo__delete`：删除待办（支持携带 `undoCreatedAt` 做回执条件撤销）并清理关联提醒。

### 日程（`calendar`）

- `calendar__create`：创建日程，支持 `title`、`startDate`（全天或无时刻日期）、`startAt`/`endAt`（带偏移时间戳，定时日程缺省 `endAt` 时默认按 `startAt` 后 30 分钟计算）、`allDay`、`timeZone`（IANA 时区）、`location`、`notes` 与可选 `reminderAt`（通过 `schedule` + `notify` 投递系统通知）。
- `calendar__list`：按 `all`、`today`、`week`、`upcoming` 筛选、关键词检索（标题/地点/备注）或按 `id` 精确读取，支持分页。
- `calendar__update`：按 `id` 更新日程字段与关联提醒，校验结束时间晚于开始时间。
- `calendar__delete`：删除日程（支持 `undoCreatedAt` 条件撤销）并取消提醒。

### Obsidian 笔记（`obsidian`）

- `obsidian__search`（`readOnly: true`）：在已授权绑定的本地 Obsidian vault 内按文件名与 Markdown 正文检索匹配条目。
- `obsidian__read`（`readOnly: true`）：按 vault 内相对路径读取笔记正文（截断上限 8,000 字符）并返回当前文件的 `sha256` 摘要。
- `obsidian__write`（`confirm: true`、`surface: "chip"`）：更新 vault 内笔记全文，必须提供前置读取获得的 `expectedSha256`。调用前触发显式确认，执行时由 Go 宿主 `os.OpenRoot` 与 `expectedSha256` 校验防止路径逃逸与并发覆盖；磁盘版本已变更时返回 `{ written: false, conflict: true, currentSha256, path }`。

### 宿主辅助工具

- `app__current_time`（只读）：由 `XtworkPluginMcp.ts` 直接提供，返回本机当前 `iso`、`localDate`、`localTime`、`timeZone`（IANA）、`weekday` 与 `offsetMinutes`，供模型解析「明天」「下周三」等相对日期。

工具目录预算计入 `app__current_time` 的名称、描述与输入模式，包含数组分隔符共 213 字节。

## 会话隔离、去重与审批边界

- **会话绑定与 IM 隔离**：MCP 工具须绑定本地对话会话。桌面本机对话可调用全部已启用插件工具；IM 或受保护线程经 `XtworkImMcp.ts` 的 `imToolAllowed` 执行 fail-closed 过滤，仅开放 `app__current_time` 与 `todo__*`（支持 `scope: "current" | "private"` 隔离），禁止暴露与调用 `calendar__*` 及 `obsidian__*`。禁用插件后会通过 `visibilityLayer` 隐藏并发送 `notifications/tools/list_changed`。
- **请求幂等去重**：`XtworkPluginMcp.ts` 将 `providerSessionId`、`mcp-session-id`、工具名与 JSON-RPC `id` 哈希为 `context.operationKey`。在同一个 MCP 会话内重发创建请求时，`todo__create` 与 `calendar__create` 返回原记录而不会重复创建；重连后的新请求或模型重新发起的调用计为新操作。
- **交互审批流程（`confirm: true`）**：Go 宿主对声明 `confirm: true` 的工具及 `fs.folder.write` 强制要求 `approved: true`。在桌面对话中，调用经 `XtworkPluginApprovals` 挂起并通过时间线内联的 `PluginApprovalBanner` 展示参数与文件路径供用户批准或拒绝（180 秒超时）；在 IM / 受保护线程中经 `XtworkIm.approvals.require` 挂起审批。

## 对话回执与 `@` 上下文引用

- **操作回执（`PluginActionReceipt`）**：`todo__create`、`calendar__create`（均声明 `surface: "chip"`）和 `obsidian__write` 的 `structuredContent` 经 `readPluginActionReceipt` 投影到对话时间线，展示结果摘要、打开对应面板按钮及创建类操作的一键撤销（若用户已修改或完成记录则提示不可撤销；撤销后同请求重发不会复现）。
- **`@` 上下文引用（`usePluginMentions` / `PluginContextChip`）**：桌面本机输入框输入 `@` 时检索所有已启用且声明 `contextKinds` 的插件（`todo-item`、`calendar-event`、`obsidian-note` 及自定义本地插件类型），选中后调用 `/api/xtwork/plugins/context/resolve` 缓存并在输入框渲染为可移除的 `PluginContextChip`。单条上下文载荷上限为 8,000 字符，单条消息插件上下文总预算上限为 24,000 字符。

## 验证

在仓库根目录运行 Go 宿主与服务端/前端相关测试：

```sh
cd plugin-host
go vet ./...
go test -race ./...
```

Go 集成测试（`host_test.go`、`lifecycle_test.go`、`folder_test.go`、`capabilities_test.go`）覆盖了 `todo`、`calendar`、`obsidian` 内置插件加载与调用、去重、定时提醒与 7 天补发、`fs.folder` 沙箱与 `expectedSha256` 并发冲突、`confirm: true` 未审批拦截、上下文检索/推荐/解析（含 `/api/xtwork/plugins/context/suggest`）及本地插件原子安装重载。契约详情见 [v2 插件契约（PD-01）](plugin-contract-v2.md)，服务端与前端测试见 [插件 v2 运行时与管理界面](plugin-v2.md#验证状态) 与 [桌面预览](desktop-foundation.md#待办插件)。
