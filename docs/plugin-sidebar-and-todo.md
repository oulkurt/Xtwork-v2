# 侧边栏插件双形态、右侧并排停靠与待办规划器设计

本文档记录小瞳 Work 插件系统 `api: 2` 的左侧边栏双位置槽位机制、全局跨对话右侧并排停靠宿主（Right Panel Docking）、新版待办时间块规划器（参考 `krl-gr/upcomputer` 的 Planner UI 改造），以及用户通过 AI 生成插件时的位置与停靠规范。

## 1. 左侧边栏双形态槽位（`sidebar-top` / `sidebar-bottom`）

清单 Schema 定义于 [plugin-manifest.schema.json](../plugin-host/protocol/v2/plugin-manifest.schema.json)，`contributes.views[].placement` 支持：

| `placement` | 归属槽位 | 侧边栏渲染形态 | 兼容说明 |
| --- | --- | --- | --- |
| `sidebar-top` | 边栏顶部 | 全宽导航行（图标 + 标题），位于领航员与对话列表上方 | 推荐显式值 |
| `sidebar` | 边栏顶部 | 同 `sidebar-top` | 历史别名 |
| `sidebar-bottom` | 边栏底部 | 底部工具栏紧凑图标按钮 + 悬停标题提示，与设置、用量并排 | 推荐显式值 |
| `panel` | 边栏底部 | 同 `sidebar-bottom` | 向后兼容默认值 |
| `settings` | 非侧边栏 | 不进入侧边栏入口 | 设置类视图保留 |

### 实现模块

- **纯数据分区模型**：[pluginSidebarModel.ts](../overlay/files/apps/web/src/components/plugins/pluginSidebarModel.ts) 提供 `resolveSidebarPosition`、`primaryInteractiveViewForPlugin`、`partitionSidebarPlugins` 与 `sidebarPlacementLabel`。
- **侧边栏双槽位组件**：[PluginSidebarSlots.tsx](../overlay/files/apps/web/src/components/plugins/PluginSidebarSlots.tsx) 导出 `PluginSidebarTopSlot`（通过 [052-plugin-sidebar-top-slot.patch](../overlay/patches/052-plugin-sidebar-top-slot.patch) 挂载于 `Sidebar.tsx` `fixedHeader` 顶部）和 `PluginSidebarBottomSlot`（兼容别名 `PluginSidebarSlots`，挂载于 `SidebarChrome.tsx` 底部工具栏）。
- **单一弹窗宿主**：[PluginRuntimeSync.tsx](../overlay/files/apps/web/src/components/plugins/PluginRuntimeSync.tsx) 统一持有唯一的 `PluginModalHost`，确保从边栏顶部、边栏底部、`/settings/plugins`「打开面板」或对话回执打开视图时不会产生重复弹窗，且在设置页内同样可直接打开面板。
- **插件设置展示**：[XtworkPluginsSettings.tsx](../overlay/files/apps/web/src/components/settings/XtworkPluginsSettings.tsx) 为带视图的插件显示「边栏顶部」或「边栏底部」标识徽章，并在声明 `defaultSurface: "right-panel"` 时展示「默认右侧并排」徽章。

## 2. 右侧并排停靠宿主与双向对话闭环

为支持待办规划器及任意已启用的 `api: 2` 插件（含未来用户通过 AI 生成的插件）与对话并排协同，系统新增了一套最小侵入上游补丁的全局停靠层：

- **清单扩展（`defaultSurface`）**：[plugin-manifest.schema.json](../plugin-host/protocol/v2/plugin-manifest.schema.json) 与 [manifest.go](../plugin-host/internal/plugins/manifest.go) 在 `contributes.views[]` 中新增可选字段 `defaultSurface: "modal" | "right-panel"`（默认为 `"modal"`）。`plugins/todo` 声明 `defaultSurface: "right-panel"`，点击左侧边栏顶部的「待办」时默认直接在对话右侧并排打开；其他已启用插件也可从右侧栏 `+` 菜单停靠或在弹窗标题栏点击「停靠到右侧栏」切换。
- **全局跨对话常驻与 `iframe` 保活**：
  - 状态存储于 [pluginDockStore.ts](../overlay/files/apps/web/src/components/plugins/pluginDockStore.ts)（持久化至 `localStorage` 键 `xtwork:plugin-dock:v1`，记忆打开状态、已停靠标签列表与当前激活标签）。
  - 停靠宿主 [PluginDockHost.tsx](../overlay/files/apps/web/src/components/plugins/PluginDockHost.tsx) 通过 [054-plugin-right-panel-dock.patch](../overlay/patches/054-plugin-right-panel-dock.patch) 挂载在 `_chat.tsx` 的对话路由布局层，与 `ThreadRouteView` 并列；切换普通对话、新建草稿、暂切设置页或临时切换 Diff/浏览器面板时，已打开的插件 `iframe` 保持挂载不重载，滚动位置与草稿不丢失。
  - 在宽屏（`> 980px`）复用 `usePreviewPanelInlineSize`（默认 `480px`，最小 `360px`，宽度持久化于 `xtwork:plugin-dock-width`）与 `RightPanelResizeHandle`，拖拽宽度期间对 `iframe` 设置 `pointer-events: none` 防止跨源指针拦截；在窄窗（`<= 980px`）自动回落为 `RightPanelSheet` 右侧抽屉。
  - 标题栏提供多插件标签切换、`+` 添加已启用插件菜单、「在大窗中打开」（与 [PluginModalHost.tsx](../overlay/files/apps/web/src/components/plugins/PluginModalHost.tsx) 中的「停靠到右侧栏」双向互切，共享 [PluginSurfaceContent.tsx](../overlay/files/apps/web/src/components/plugins/PluginSurfaceContent.tsx) 且保证同一视图不会同时存在两个实例）以及关闭按钮。
- **与单对话右侧栏互斥协调**：在 `ChatView.tsx` 中，当用户主动打开当前对话的 Diff、浏览器或文件面板时，全局停靠层自动让位收起（同时保持 `iframe` 温热）；当用户主动打开或切换到停靠插件时，自动收起当前对话的右侧面板，避免出现双右侧栏挤压对话区。`RightPanelTabs.tsx` 的 `+` 菜单与空态启动器同步列出已启用插件（待办支持面板内单键 `K`）。
- **无冲突全局快捷键**：支持 `⌘⌥K`（macOS）/ `Ctrl+Alt+K`（Windows/Linux）全局切换停靠待办规划器，并在 `todo.html` 内转发同组合键，避开语音输入热键（`右 ⌘`、`右 Alt`、`⌥Space`、`Alt+Shift+Space`、`⌘⇧M`、`⌘⇧D`）及所有上游内置快捷键。
- **沙盒安全边界内的双向协同**：
  - **规划器 → 对话**：保持 `PluginViewFrame.tsx` 的 `sandbox="allow-scripts allow-forms"` 与严格 CSP 不变，通过 `xtwork:plugin-view` 新增 `type: "insertContext"` 桥接消息，预热 `resolveAndCachePluginContext` 并派发 `xtwork:plugin-insert-context`，由 `ChatView.tsx` 调用 `pluginContextReference` 注入结构化上下文标签到 `ChatComposer`。
  - **对话 → 规划器**：AI 调用 `todo__create` / `todo__plan` 后经 `plugin.viewsNotify` 实时刷新；`todo.html` 在行内标题编辑或快捷弹层输入期间延迟合并刷新并在提交/取消后立即补刷，避免打断编辑。

## 3. 新版待办规划器（`plugins/todo`）

新版待办插件（[plugin.json](../plugins/todo/plugin.json)、[worker.js](../plugins/todo/worker.js)、[todo.html](../plugins/todo/ui/todo.html)）默认以 `placement: "sidebar-top"`、`defaultSurface: "right-panel"` 展示，核心能力与交互设计参考 `krl-gr/upcomputer` 的 Planner：

- **双实体模型**：
  - 任务/习惯条目（`item:<id>`）：支持 `kind: "task" | "routine"`、分组 `group`、截止日期与时间、预计时长 `duration`、优先级、独立归档状态 `archived` 与备注，完整兼容已有 `todo__create`、`todo__list`、`todo__update`、`todo__complete`、`todo__delete` 与 `onContext` 契约。
  - 日程排期条目（`entry:<id>`）：独立于任务完成状态，支持同一待办或习惯安排到多天或多个时段，具备 `open` / `done` / `skipped` 状态、顺延或复制到下一天、以及提前提醒（默认开始前 10 分钟，经 `xtwork.schedule` 与 `xtwork.notify` 触发）。新增 `todo__plan` 工具供智能体直接排入日期与时间块。删除单个未关联领航员的待办后，5 秒撤销快照同时保存并回传每条排期的原始 `order`，恢复时保持当天排期顺序不漂移（实测效果见 ![待办撤销恢复排期顺序](screenshots/todo-undo-order-restored.png)）。
- **响应式分栏与窄侧栏适配**：
  - 宽屏（大弹窗或拉宽至 `>= 760px`）默认左右分栏（左侧待办/习惯列表可拖拽调宽，右侧周规划区可折叠）；并排停靠（`360px`–`540px`）自动进入紧凑上下布局，周排期区默认高度 `38%` 并在 `< 430px` 自动精简导航顶栏、`< 400px` 自动切为单日列，保证 `360px` 最小宽度下零横向溢出。
  - 任务行与上下文菜单均内置「引用到当前对话」入口，一键把待办作为结构化 `todo-item` 上下文插入左侧对话输入框。
  - **队列视图（Queue）**：1/2/3/7 天并排日列，点击列头标定目标日后可在列表行一键排入；支持从列表直接拖入日列或跨天拖拽。
  - **时间轴视图（Calendar）**：24 小时网格、顶部不限时排期区、红线当前时刻指示、重叠时间块自动分列、双击空槽新建、拖拽落地 15 分钟吸附，以及卡片底边拖拽实时调整时长。
  - **视觉与主题**：分组确定性配色（字母/首字徽标 + 现代色块左竖条或经典边框切换），完全消费宿主注入的浅色/深色 Design Tokens。

## 4. 插件宿主生命周期并发约束（`plugin-host`）

为消除 `plugins.reload`、`plugins.uninstall` 与定时任务、按名视图调用及同 ID 重装之间的并发竞态，[host.go](../plugin-host/host.go) 统一按 `opMu` → `h.mu` 的加锁顺序执行状态复核与目录清理：

- **定时任务（`runSchedules`）**：在 `h.mu` 下快照候选插件与 `pluginID`，通过 `takeDueForPlugin` 在 `opMu` 与 `h.mu` 保护下复核未卸载、已启用、未失败且具备 `schedule` 权限后再调用 `takeDue`，防止卸载删数据目录后 `takeDue` 写盘重建目录；执行前经 `invokePluginWithCheck` 再次复核 `schedule` 权限，并以快照 `pluginID` 落盘审计。
- **按名称调用视图（`views.call`）**：进入 `opMu` 与 `h.mu` 后同步复核 `plugin.load.View`、`h.tools[name]` 归属关系，以及 `plugin.revision` 变化后的最新工具入参 schema。
- **卸载清理顺序与外观插件启停（`uninstallPlugin` / `setEnabled`）**：卸载先在锁内标记 `uninstalled = true`、停用并刷新工具目录，待 worker 关闭且 `installed/<id>` 与可选 `data/<id>` 目录全部删除完成后再从 `h.plugins` / `h.appearances` 释放 ID，期间对列表、注册表、工具目录与调度不可见；外观插件的 `setEnabled` 同步纳入 `app.opMu` 与 `app.uninstalled` 复核。确定性回归测试位于 [lifecycle_concurrency_test.go](../plugin-host/lifecycle_concurrency_test.go)。

## 5. AI 生成插件规范（`plugin-creator`）

内置技能 [plugin-creator/SKILL.md](../runtime/pi/skills/plugin-creator/SKILL.md) 已接入 [system-prompt.md](../runtime/pi/system-prompt.md) 与 [xiaotong-coach/SKILL.md](../runtime/pi/skills/xiaotong-coach/SKILL.md)。用户让 AI 生成 `api: 2` 插件时，智能体会评估边栏落位（`sidebar-top` / `sidebar-bottom`）与默认打开形态（`defaultSurface: "right-panel" | "modal"`），输出对应清单模板、沙箱 `worker.js`、窄栏自适应的严格 CSP 单文件 `ui/*.html`，以及可选的 `insertContext` 对话引用桥接。
