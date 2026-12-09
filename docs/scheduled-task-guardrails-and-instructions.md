# 定时任务防重入、连续失败熔断与领航员受控指令迁移（Phase 3）

本文档记录 `xtwork_v2` 在 Phase 3 中落地的两类安全与可维护性护栏：定时任务的 `Forbid` 防重入、连续失败自动熔断及仅人类可启用闸门，以及领航员内置指令模板的版本化受控迁移。两者均采用独立 SQLite 边表与 `/api/xtwork/im/*` 桌面鉴权接口，不改动 `packages/contracts/src/rpc.ts`。

## 1. 定时任务防重入、连续失败熔断与人工启用闸门

### 核心模块与数据表
- 服务端模块：`overlay/files/apps/server/src/im/XtworkScheduledTaskGuard.ts`
- 上游最小挂点：`overlay/patches/056-scheduled-task-guardrails.patch`（挂载 `ScheduledTaskService.ts`、`OrchestratorMcpService.ts` 与 `ScheduledTasksSettings.tsx`）
- 持久化边表：`xtwork_scheduled_task_guards`，与 `scheduled_tasks` 共享同一 SQLite 事务边界，记录 `concurrency_policy`、`consecutive_failures`、`max_consecutive_failures`、`circuit_open`、`circuit_opened_at`、`circuit_reason`、`last_spawned_thread_id`、`last_skipped_at`、`last_skip_reason` 与 `human_enable_required`。

### 三层防雪崩护栏
1. **防重入策略（`concurrencyPolicy`）**：
   - `forbid`（默认，运行中跳过）：每次定时触发前检查该任务绑定的线程或上一次派生的线程（`last_spawned_thread_id`），若仍存在 `queued` / `running` / `starting` 回合或待审批请求（`pendingRuntimeRequest`），则跳过本次触发、顺延下一次执行时间并记录 `last_skip_reason`，不计入失败次数。
   - `forbid_unarchived`（未归档跳过）：只要上一次派生的线程尚未归档、删除或收尾（`archivedAt == null && settledAt == null`），就跳过新的定时触发，防止积压大量未处理线程。
   - `allow`（允许重叠）：显式放行并发触发。
2. **连续失败自动熔断（Circuit Breaker）**：
   - 默认阈值 `maxConsecutiveFailures = 5`（支持在 1–20 范围内按任务调整）。
   - 在调度派发失败（`markCompleted`）、异步执行失败（`recordRunOutcome`）及卡死回收（`releaseStuckRun`）三条路径统一累加 `consecutive_failures`；一旦某次运行成功完成（`completed`），立即归零。
   - 连续失败达到阈值时，同一事务内将 `circuit_open = 1`、`human_enable_required = 1`，并自动将 `scheduled_tasks.enabled = 0`、`next_run_at = NULL`，在 `last_run_error` 中写入明确熔断原因。
3. **仅人类可启用闸门（Human-Only Enable Gate）**：
   - 智能体通过 MCP `schedule_task` 新建定时任务时，无论入参 `enabled` 为何值，均强制落盘为 `enabled = false` 并标记 `human_enable_required = 1`，等待用户在“设置 -> 定时任务”中人工启用。
   - 智能体通过 MCP `updateScheduledTask` 试图将暂停态、熔断态或带 `human_enable_required` 标记的定时任务改为 `enabled: true` 时，服务端与 MCP 层双重拒绝。
   - 用户在桌面设置页手动打开开关或点击“重置熔断并启用”时，自动清零连续失败计数与熔断标记并解除人工闸门。

## 2. 领航员受控指令版本迁移

### 核心模块与数据表
- 服务端模块：`overlay/files/apps/server/src/im/XtworkLeaderInstructions.ts`
- 前端组件：`overlay/files/apps/web/src/components/leader/LeaderInstructionUpdateCard.tsx`（挂载于 `LeaderSupervisoryBar.tsx` 的管理抽屉中）
- 持久化表：`xtwork_leader_instruction_state`，记录 `template_id`、`applied_version`、`base_role_hash`、`dismissed_version` 与 `previous_role_backup`。

### 防静默覆盖原则
- 目录 `LEADER_INSTRUCTION_CATALOG` 为 4 个内置角色模板（私人助理、群聊帮手、编程搭档、翻译）维护 `v1` 历史文本哈希与 `v2` 新版规范（涵盖静默记忆卫生、后台任务 `blocked` / `handoff` 汇报规范与定时任务人工启用边界）。
- `evaluateLeaderInstructionUpdate` 通过 SHA-256 哈希精确判断当前领航员的 `role` 是原版未改（`customized: false`）还是经过用户自定义编辑（`customized: true`），**绝不静默覆写任何用户自定义设定**。
- 前端提供可展开的“当前指令 vs 新版建议”对比预览与四种显式操作：
  - **追加新版规范（保留原设定）**（`mode: "append"`）：面向已自定义领航员，完整保留原文并把新版增量规范追加在末尾。
  - **一键升级 / 替换为新版（可撤回）**（`mode: "replace"`）：升级前自动把旧版原文备份到 `previous_role_backup`。
  - **撤回上一版**（`revert`）：随时一键恢复备份原文并自动标记忽略当前版本，避免反复打扰。
  - **忽略此版本**（`dismiss`）：写入 `dismissed_version`，直到更高版本发布前不再提示。

## 3. 新增 HTTP 接口汇总

均受桌面端 `desktop-bootstrap` 鉴权保护（非桌面端调用返回 `403`），位于 `/api/xtwork/im/*`：

| 方法与路径 | 用途 |
| --- | --- |
| `GET /api/xtwork/im/scheduled-tasks/guards` | 获取全部定时任务的防重入策略、连续失败次数、熔断状态与人工启用标记 |
| `PATCH /api/xtwork/im/scheduled-tasks/:taskId/guard` | 更新指定定时任务的 `concurrencyPolicy` 与 `maxConsecutiveFailures`（兼容 `POST`） |
| `POST /api/xtwork/im/scheduled-tasks/:taskId/reset-circuit` | 人工重置熔断状态、清零连续失败计数并清除人工启用闸门 |
| `POST /api/xtwork/im/leaders/:id/instructions/apply` | 应用新版领航员指令（`mode: "replace" \| "append"`），自动保留旧版备份 |
| `POST /api/xtwork/im/leaders/:id/instructions/dismiss` | 忽略当前版本的领航员指令升级提示 |
| `POST /api/xtwork/im/leaders/:id/instructions/revert` | 撤回最近一次指令升级，恢复旧版角色设定 |

## 4. 关联文档

- Phase 1（领航员主权记忆与跨对话 `@` 路由）：[navigator-memory-and-mentions.md](./navigator-memory-and-mentions.md)
- Phase 2（待办驱动后台任务队列与阻塞唤醒）：[navigator-task-queue.md](./navigator-task-queue.md)
