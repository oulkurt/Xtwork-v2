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

## 2. 领航员角色模板与最新 ROLE.md

### 单一真源与七个角色模板
- 共享模板与规则真源：`overlay/files/packages/shared/src/xtworkNavigatorTemplates.ts`（经 `@t3tools/shared/xtworkTeam` 统一导出）。
- 服务端模块：`overlay/files/apps/server/src/im/XtworkLeaderInstructions.ts`、`overlay/files/apps/server/src/im/XtworkImService.ts`、`overlay/files/apps/server/src/im/XtworkImDispatch.ts`。
- 前端共享选择器：`overlay/files/apps/web/src/components/leader/NavigatorRoleTemplatePicker.tsx`，统一复用于侧栏新建领航员（`LeaderSidebarSlot.tsx`）、管理抽屉角色编辑（`LeaderSupervisoryBar.tsx`）与对话转领航员（`PromoteToNavigatorDialog.tsx`）。

### 模板与防静默覆盖约定
- 普通领航员统一按固定顺序提供七个轻量模板：**设计师、产品经理、开发者、研究员、运维、规划师、评审员**（英文 UI 下显示对应英文标签，预填的 `ROLE.md` 提示词统一使用精简中文并直接包含最新工作风格与安全规则）。
- 点击模板仅在本地表单预填名字与中文 `ROLE.md`，不自动创建或立即保存；更换模板时自然切换自动填入的名字，若用户已编辑名字或已有已保存名字则不覆盖，取消编辑不破坏已写入资料。
- 总主管沿用总主管职责预设（`CHIEF_NAVIGATOR_ROLE_PRESETS`）并直接采用最新规范，不套用七个普通角色模板；新建总主管直接将最新总主管 `ROLE.md` 写入 SQLite 与磁盘。若数据库尚未创建总主管但磁盘已有迁入或独立的 `ROLE.md`，桌面首次创建与侧栏创建复用同一保护规则：未收到用户主动改写的自定义角色时优先保留已有 `ROLE.md` 不覆写，读取失败时 fail-closed 中止而不当作空文件覆盖。
- 新建全新空白领航员会话且未传显式模型时，服务端按「项目默认 → 用户默认 → `xtworkPi` 已核实非公司个人模型 → 开发态真实存在的 `xtwork/standard` → 未选择态 `default`」解析，不虚构 `xtwork/standard`、不隐式选公司模型，也不改动已有对话、草稿或显式模型选择。
- 已移除旧版“领航员指令有新版建议（v1 → v2）/ 追加新版规范 / 替换 / 忽略”卡片及管理按钮提醒红点，服务端不再将自定义角色或总主管兜底误报为待升级（`status` 恒为 `up_to_date`，`hasInstructionUpdate` 恒为 `false`）。
- 保留 `xtwork_leader_instruction_state` 表与旧版备份撤回兼容接口；老用户自定义 `ROLE.md`、私有记忆、备份与历史永不静默覆盖或清空，旧版普通模板文本原封保留为用户文本，仅对空白或精确匹配旧原厂短句的总主管做无侵入读兼容。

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
