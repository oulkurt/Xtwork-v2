# 领航员后台任务队列、跨领航员交接与阻塞唤醒（Phase 2）

本文档记录 `xtwork_v2` 领航员（Navigator）在 Phase 2 中落地的后台任务调度闭环：待办一键派发至领航员后台队列、按领航员串行执行、跨领航员状态与标签交接、以及阻塞提问后的人工回复唤醒。所有状态机与执行调度均落在服务端独立表 `xtwork_leader_tasks` 中，与 `plugins/todo` 沙箱存储解耦，且不修改 `packages/contracts/src/rpc.ts`。

## 1. 服务端任务队列与有限状态机

### 核心模块与数据表
- 服务端模块：`overlay/files/apps/server/src/im/XtworkLeaderTaskQueue.ts`
- 单一真相源为 SQLite 表 `xtwork_leader_tasks`，记录归属领航员 `leader_id`、关联待办 `todo_item_id`、标题与说明、状态 `status`、标签 `tags_json`、阻塞原因 `blocked_reason`、完成摘要 `result_summary`、交接来源与说明 `handoff_from_leader_id` / `handoff_note`、专属执行线程 `thread_id` 与最近一次运行 `run_id`，以及重试计数 `attempt_count` / `max_attempts`。

### 显式有限状态机与幂等保障
- 支持 5 个状态：`queued`、`in_progress`、`blocked`、`done`、`cancelled`。
- 合法流转由 `ALLOWED_TASK_TRANSITIONS` 强制约束，例如 `done` 不可直接跳回 `in_progress`，`blocked` 必须先经用户唤醒回到 `queued` 才能再次调度；若状态设为 `blocked`，必须提供非空的 `blockedReason`。
- **待办幂等去重**：通过 `todoItemId` 派发任务时，若该待办已有处于 `queued` / `in_progress` / `blocked` 的活跃任务，事务内直接返回已有任务与 `deduped: true`，避免重复建单。
- **按领航员串行执行**：每位领航员持有一把容量为 1 的信号量（`Semaphore(1)`），保证同一领航员按 FIFO 顺序串行推进后台任务，不会在后台并发争抢。
- **专属执行线程与重启恢复**：每个任务首次调度时在独立线程 `xtwork-task-<taskId>-<attempt>` 上执行，不污染领航员的主置顶对话；服务重启时执行 `reconcileStaleTasks()`，将遗留的 `in_progress` 任务依据最后一次 run 状态自动收敛为 `done`（并触发待办回写）或 `blocked`。
- **暂停与恢复联动**：领航员处于 `paused` 时允许继续接收入队任务但不派发执行；调用 `POST /api/xtwork/im/leaders/:id/resume` 恢复后自动调用 `kickLeader` 拉起积压队列。

### 与待办插件的解耦同步
- 任务完成（`done`）且关联了 `todoItemId` 时，服务端通过 `XtworkPlugins.host.callView({ pluginId: "todo", method: "complete" }, { id: todoItemId, done: true })` 执行 best-effort 回写，并下发 `plugin.viewsNotify("todo")` 刷新前端待办视图。
- 同步失败只记日志，不回滚或破坏 `xtwork_leader_tasks` 的权威状态。

## 2. 阻塞唤醒与跨领航员交接

### 阻塞唤醒（Blocked Wakeup）
- 领航员在执行后台任务时，如缺少关键决策、凭证或范围确认，可调用 `navigator__task_update` 将任务置为 `blocked` 并写明具体问题（`blockedReason`）。
- 阻塞数量会计入侧栏领航员徽标及顶栏 `Needs You` 计数（并与线程列表去重，避免重复计数）。
- 用户在 `Needs You` 抽屉的 `LeaderTaskQueuePanel` 中直接回复决策并点击“回复并唤醒”（`POST /api/xtwork/im/leaders/:id/tasks/:taskId/wake`），任务会清空 `blockedReason`、按需提升 `maxAttempts`、回到 `queued`，并**复用同一任务执行线程 `thread_id`** 将用户的回复作为续跑输入发给领航员继续完成。

### 跨领航员状态与标签交接（Handoff）
- 用户（通过队列面板的“转交”）或模型（通过 `navigator__task_handoff`）均可把活跃任务转交给另一位未归档领航员。
- 交接动作会保留原有标签，自动追加 `handoff:<原领航员名>` 与附加标签，记录 `handoffFromLeaderId` 和 `handoffNote`，并**显式清空 `thread_id` 与 `run_id`**。
- 接手领航员会在全新的专属任务线程中结合 `handoffNote` 独立执行，确保两位领航员的私有对话上下文与记忆严格隔离，不会越权泄漏。

## 3. MCP 工具与安全边界

- 工具注册位置：`overlay/files/apps/server/src/im/XtworkImMcp.ts`
  - `navigator__task_list`：列出当前领航员的后台任务队列与状态。
  - `navigator__task_update`：更新绑定任务的状态（`in_progress` / `blocked` / `done`）、`blockedReason`、`resultSummary` 与标签。
  - `navigator__task_handoff`：将绑定任务附带交接说明与标签转交给另一位领航员。
- **严格隔离（Fail-Closed）**：
  - `imToolAllowed` 仅在桌面端领航员置顶对话和领航员后台任务线程中放行 `navigator__task_*`，通过 `overlay/patches/055-navigator-bot-upgrade.patch` 的 `isNavigatorTool` 过滤确保普通对话完全看不到这些工具，保持普通对话的 `AgentContextBudget` 零增长。
  - 受保护的远程 IM 群聊与私聊回合严禁暴露或调用 `navigator__task_*`（`runNavigatorTaskTool` 直接拒绝带 `execution` 的调用）。
  - 后台任务线程仅允许更新或转交自身绑定的 `taskId`，禁止跨任务篡改。
  - `XtworkPolicyHook` 将后台任务线程纳入 `isLeaderPinnedThread` 与 `resolveNavigatorTurnContext`，使任务线程自动获得所属领航员的角色设定与私有记忆，同时不破坏跨领航员隔离。

## 4. 新增 HTTP 接口汇总

均受桌面端 `desktop-bootstrap` 鉴权保护（非桌面端调用返回 `403`），位于 `/api/xtwork/im/*`：

| 方法与路径 | 用途 |
| --- | --- |
| `GET /api/xtwork/im/tasks` | 查询后台任务列表（支持 `leaderId`、`status`、`todoItemId` 筛选） |
| `GET /api/xtwork/im/leaders/:id/tasks` | 查询指定领航员的后台任务队列与统计计数 |
| `POST /api/xtwork/im/leaders/:id/tasks` | 派发新后台任务（支持 `todoItemId` 幂等去重） |
| `PATCH /api/xtwork/im/leaders/:id/tasks/:taskId` | 更新任务状态、阻塞原因、完成摘要或标签（兼容 `POST .../update`） |
| `POST /api/xtwork/im/leaders/:id/tasks/:taskId/wake` | 携带人工回复唤醒 `blocked` 任务，复用原任务线程续跑 |
| `POST /api/xtwork/im/leaders/:id/tasks/:taskId/handoff` | 附带标签与说明跨领航员转交任务 |
| `DELETE /api/xtwork/im/leaders/:id/tasks/:taskId` | 取消任务并中断在途 run（兼容 `POST .../cancel`） |

此外，`GET /api/xtwork/im/leaders` 与 `GET /api/xtwork/im/leaders/:id/overview` 已同步返回 `tasks`、`taskCounts`，并将 `blockedCount` / `inProgressCount` 汇总进领航员状态信号。

## 5. 前端与待办插件交互

- **任务派发弹窗**：`overlay/files/apps/web/src/components/leader/AssignTaskDialog.tsx`（由 `LeaderSidebarSlot.tsx` 挂载并通过 `createPortal` 渲染到 `document.body` 顶层 `z-[60]`，避免被侧栏层叠上下文或主对话区遮挡），支持选择执行领航员、编辑标题/验收要求/标签并提交后台队列。
- **Needs You 任务队列面板**：`overlay/files/apps/web/src/components/leader/LeaderTaskQueuePanel.tsx`（集成于 `LeaderSupervisoryBar.tsx` 的 `Needs You` 抽屉），支持状态筛选、快捷派发、阻塞任务内联回复唤醒、跨领航员转交、直达任务对话与取消任务。
- **待办插件桥接**：
  - `overlay/files/apps/web/src/components/plugins/PluginViewFrame.tsx` 在不放宽 `sandbox="allow-scripts allow-forms"` 的前提下，通过 `postMessage` 处理 `assignTask` 与仅限 `pluginId === "todo"` 的 `listLeaderTasks` 请求，并监听 `xtwork:leaders-changed` 实时推送刷新通知。
  - `plugins/todo/ui/todo.html` 在待办条目与右键菜单新增“派给领航员后台执行”入口，并展示领航员实时状态徽章（排队中 / 执行中 / 待确认 / 已完成）。

## 6. 关联文档

- 总主管 V1 真实工作线程、Checkout 写锁调度与 Pi 真只读架构：[chief-navigator-v1.md](./chief-navigator-v1.md)
- Phase 1 设计与记忆隔离：[navigator-memory-and-mentions.md](./navigator-memory-and-mentions.md)
- Phase 3 定时任务防重入熔断与受控指令迁移：[scheduled-task-guardrails-and-instructions.md](./scheduled-task-guardrails-and-instructions.md)
