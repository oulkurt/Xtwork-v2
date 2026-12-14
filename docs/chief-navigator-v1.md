# Chief Navigator V1 后端架构（Slices 1–6）

本文档记录 `xtwork_v2` 总主管（Chief Navigator）V1 完整后端 6 个切片的架构设计与实现规范：总主管身份与安全迁移、真实工作线程派单与受控 MCP 工具、基于工作目录写锁的并发调度与 Pi 真只读模式、事件驱动投影与事务型汇报 outbox、双向继续工作与 WorkCard HTTP/SSE 协议，以及无项目工作线程原地保存为项目与完整权限矩阵。

所有新增业务逻辑均落在 `overlay/files/apps/server/src/im/`，上游接入通过最小补丁 `overlay/patches/067-chief-navigator-orchestration.patch` 完成，保持 `packages/contracts/src/rpc.ts`、`Orchestrator.ts` 与 `EventSink.ts` 零修改。

## 1. Slice 1：总主管身份与安全迁移

### 数据表与幂等迁移
- 服务端模块：`overlay/files/apps/server/src/im/XtworkLeaderStore.ts`
- 新增单行配置表 `xtwork_leader_settings(id INTEGER PRIMARY KEY CHECK(id = 1), primary_leader_id TEXT, primary_request_id TEXT)`，并在 `xtwork_leaders` 中通过事务内 `PRAGMA table_info` 幂等补齐 `default_project_id TEXT`。
- **老库无损升级**：若库中已有未归档领航员，优先将 `leader-default`（或最早创建的活跃领航员）回填为 `primary_leader_id`（`ON CONFLICT(id) DO NOTHING`，重复迁移不覆盖用户已选总主管），原有领航员、记忆、线程、IM 绑定 epoch 与暂停版本完全保留。
- **新库不再隐式建人**：移除启动、列表与概览路径中的隐式 `ensureDefaultLeader()` 调用；未创建总主管时，IM 绑定请求以 `PRIMARY_LEADER_REQUIRED` 拒绝，`GET /api/xtwork/im/connections` 保留未绑定连接并显式返回 `PRIMARY_LEADER_REQUIRED` 引导字段；禁止归档当前总主管（`PRIMARY_LEADER_ARCHIVE_FORBIDDEN`）或仍存在活跃工作线程/租约的领航员（`LEADER_HAS_ACTIVE_WORK_TASKS`）。

### 总主管桌面端 HTTP 接口
位于 `/api/xtwork/im/*`（均要求本机 `desktop-bootstrap` bearer）：

| 方法与路径 | 行为 |
| --- | --- |
| `GET /api/xtwork/im/leaders/primary` | 返回 `{ primaryLeaderId, leader, onboardingRequired }` |
| `POST /api/xtwork/im/leaders/primary` | 按 `clientRequestId` 并发串行幂等创建首位总主管（首个总主管沿用兼容 ID `leader-default`），返回 `{ primaryLeaderId, leader, threadId }` |
| `POST /api/xtwork/im/leaders` | 当库中尚无活跃领航员时，原子委派至首位总主管创建路径并沿用 `leader-default` |
| `PATCH /api/xtwork/im/leaders/primary` | 切换已有活跃领航员为总主管，并清空历史 `primary_request_id` 防止旧创建请求重放命中继任者 |
| `PATCH /api/xtwork/im/leaders/:id` | 扩展 `defaultProjectId`（支持设置或显式 `null` 清空） |

## 2. Slice 2：真实工作线程派单与受控 MCP 工具

### 任务增量字段与缓存边界
- 服务端模块：`overlay/files/apps/server/src/im/XtworkLeaderTaskQueue.ts`、`overlay/files/apps/server/src/im/XtworkLeaderWorkThreads.ts`
- `xtwork_leader_tasks` 事务内增量补齐 14 列：`origin_leader_id`、`origin_thread_id`、`origin_run_id`、`origin_request_message_id`、`origin_message_id`、`dispatch_group_id`、`dispatch_hash`、`workspace_mode`、`outcome_kind`、`waiting_reason`、`deliverables_json`、`last_synced_run_id`、`last_projected_seq`、`revision`，以及唯一/查询索引 `ux_leader_work_thread`、`ix_leader_work_origin`、`ix_leader_work_group`。
- 统一列清单与纯行水合函数 `hydrateRow`；`taskBindingByThread` 缓存仅在事务提交后通过 `registerTaskBindings` 更新。
- 旧版 `drainLeaderQueue` 与 `reconcileStaleTasks` 限定在 `origin_thread_id IS NULL`，新工作线程不再经过 `semaphoreForLeader`。

### 幂等派单与工作区规则
- `dispatchGroup` 从认证后的 MCP invocation 提取来源线程、运行和 provider session（`ProviderSessionManager` 在复用本地总主管与工作线程会话的每一回合都会刷新受信任的 MCP `runId` 绑定），强制要求来源为本机当前总主管的专属对话，并由服务端从活跃 run 读取 `originRequestMessageId = run.userMessageId`。
- 使用 `(origin, clientRequestId)` 确定性派生 `dispatch_group_id`、组内 `task_id`、`thread_id`、`launchCommandId` 与 `initialMessageId`；`dispatch_hash` 基于默认项目展开前的原始归一化输入计算，重放直接返回首次持久化的任务，同键不同内容返回 `DISPATCH_HASH_CONFLICT`。
- 批内逐项启动前先执行原子条件认领（跳过已取消项），启动前失败（scratch 不可用或 `ThreadLaunchService.launch` 失败）在单事务内原子结算 `blocked + failed` 并写入 `run_id = "launch/" + launchCommandId` 的 outbox 失败汇报（不伪造真实 T3 runId）；启动后按 `revision` 与非停止状态条件更新，发射期间被取消时立即中止新启动 run。
- `assigneeLeaderId` 直接写入 `leader_id`，通过 `ThreadLaunchService.launch` 启动真实顶层线程，无额外交接线程。
- 真实项目校验总主管与执行领航员的 `awarenessScope` 交集，不存在或无权时明确失败；无项目调用 `ensureScratchProject` 与 `folderForThread` 分配独立目录，若返回 `Option.none()` 则立即失败，禁止退回共享 scratch 根目录。

## 3. Slice 3：Checkout 写锁调度、Pi 真只读模式与可验证停止

### 按 Checkout 写锁调度器
- 服务端模块：`overlay/files/apps/server/src/im/XtworkCheckoutScheduler.ts`、零依赖门控叶子模块 `overlay/files/apps/server/src/im/XtworkCheckoutLeaseGate.ts`
- 新增租约表 `xtwork_leader_run_leases` 及唯一索引 `ux_leader_slot`（全局 1..3 后台槽位）、`ux_leader_writer`（同一 checkout 仅允许一个在途工作线程写入）、`ix_leader_checkout`。
- 目录身份由服务端结合 `ProjectionStoreV2`、`orchestrator.getThreadShell()` 与 `ProjectService` 计算：真实 Git 仓库及子目录经 `realpath` 解析到所属 Git worktree 顶层目录（不同 worktree 独立并行，同 checkout 不同子目录与符号链接共享写锁）；普通目录使用 `realpath`；无项目工作线程以独立 scratch 文件夹为身份，彼此并行；目录解析失败保持 `waiting`（`unresolved:` 键与 `waiting_reason = 'preparing'`）并随调度/扫描自动重试。
- 全局最多 3 个工作线程并发槽位（`slot` 1..3）；普通用户线程 `task_id IS NULL, slot IS NULL`，不消耗后台槽位且彼此保持原有并行；同一 checkout 下工作线程写入与其他工作线程写入及活跃用户线程双向互斥，只读工作线程可与写入并行；按 `ticket ASC` 扫描跳过被阻塞目录，不造成队头阻塞。

### EffectOutbox 领取门槛与真只读模式
- `EffectOutbox.claimableCandidatePredicate`（`claimNext` 与 `nextClaimableAt` 共用）在协调器启用后要求 `provider-turn.start` 与 `provider-turn.restart` 必须匹配 `xtwork_leader_run_leases.state = 'held'`；中断、审批与清理类 effect 不受阻。
- 只读工作线程在 `ProviderTurnStartService` 启动前复核领航员状态、`awarenessScope` 与只读 provider 能力（仅允许内置 Pi）；Pi 适配器与扩展在 `XTWORK_READONLY_WORK_THREAD=1` 下仅激活 `read,grep,find,ls` 与 `navigator__task_status`、`navigator__task_update`，硬阻断所有写入与递归工具。

### 可验证超时与停止
- 默认 15 分钟执行超时从 `admitted_at` 起算（排队不计入）。
- 超时或用户停止将租约置为 `stopping` 并标记 `waiting_reason = 'stopping'`，发送 `run.interrupt`；宽限期内未确认停止时携带明确 `runId` 调用 `ThreadManagementService.forceStopThread`；仅在正向确认目标 run 与所有关联 provider turn 均已终态后，才在同一 SQLite 事务内原子结算任务状态、写入 `failed`（超时）或 `stopped`（用户停止）汇报 outbox 并释放租约，事务提交后再触发 SSE 推送、唤醒汇报消费者并执行下一轮调度（释放 `stopLock` 后再调 `schedule()`，严格无锁嵌套）。

## 4. Slice 4：事件投影、两阶段锚定与事务型汇报 Outbox

### 事务型汇报 Outbox 表
- 服务端模块：`overlay/files/apps/server/src/im/XtworkLeaderTaskProjection.ts`
- 在 `sql.withTransaction` 内创建 `xtwork_leader_task_reports`（主键 `(task_id, run_id, report_kind)`，限制 `report_kind IN ('completed','needs_user','failed','stopped')` 与 `json_valid(payload_json)`）及部分索引 `ix_leader_report_due(next_attempt_at, created_at) WHERE delivered_at IS NULL AND superseded_at IS NULL`。
- `payload_json` 保存单次运行的不可变结果快照：`title`、`assigneeLeaderId`、`assigneeName`、`summary`、`deliverables`、`blockedReason`、`workThreadId`、`projectId`、`projectTitle`、`outcomeKind`、`runId`。

### 两阶段 `origin_message_id` 锚定
- 派单时写入 `origin_run_id` 与 `origin_request_message_id = run.userMessageId`，`origin_message_id` 初始为 `NULL`；此时 `WorkCard.originMessageId` 回退锚定到 `origin_request_message_id`。
- 当总主管线程的 `origin_run_id` 在 `turnItems` 中出现可展示的 `assistant_message`（非空 `messageId`；若存在 `final_answer` 或非 `commentary` 回复优先选取）时，在单事务中将该回合派发的整组任务 `origin_message_id` 一次性迁移并递增 `revision`，提交后向 SSE 推送 `upsert`。
- 若 `origin_run_id` 到达终态仍无 `assistant_message`，将 `origin_message_id` 固定为 `origin_request_message_id`。

### 工作线程状态机与事件投影规则
订阅 `OrchestratorV2.streamDomainEvents`（覆盖 `run.created`、`run.updated`、`provider-turn.updated`、`runtime-request.updated`、`message.updated`、`turn-item.updated`、`thread.metadata-updated`、`thread.archived`、`thread.deleted`），按 `threadId` 合并突发事件、同线程串行、跨线程并行，并在事件流重连时自动全量补偿扫描。

| 场景 | status | outcomeKind | waitingReason | Outbox 汇报 |
| --- | --- | --- | --- | --- |
| 已接受派单 / 重新排队 | `queued` | `null` | `null` | 无 |
| 等待目录 / 槽位 / 领航员暂停 / 准备 | `in_progress` | `null` | `checkout_busy` / `capacity` / `navigator_paused` / `preparing` | 无 |
| 正在执行 / 原生 `waiting` 无待用户请求 | `in_progress` | `null` | `null` | 无 |
| 原生审批请求挂起 | `in_progress` | `needs_user` | `approval` | 原子写入 `needs_user` |
| 原生用户输入请求挂起 | `in_progress` | `needs_user` | `user_input` | 原子写入 `needs_user` |
| 挂起审批/输入已解决 | `in_progress` | `null` | `null` | 未投递 `needs_user` 标 `superseded_at` |
| 终态 `completed` 且显式 `navigator__task_update(needs_user)` | `blocked` | `needs_user` | `user_input` | 原子写入 `needs_user`（不触发 Todo） |
| 终态 `completed` 正常完成 | `done` | `completed` | `null` | 原子写入 `completed`（仅此状态触发 Todo 联动） |
| 终态 `failed` 或超时中断 | `blocked` | `failed` | `null` | 原子写入 `failed` |
| 正在停止（provider turn 未停） | `in_progress` | `null` | `stopping` | 等待确认后再写入 |
| 用户停止 / 线程归档删除 | `cancelled` | `stopped` | `null` | 原子写入 `stopped` |

核心投影保障：
- **单调快照序号保护**：读取 `ProjectionStoreV2.getThreadSnapshot(threadId)`，若 `snapshotSequence < last_projected_seq` 则直接忽略过期快照。
- **活跃优先与多回合扫描**：同时存在执行中与排队中的未来 run 时优先展示执行中 run；新 run 创建后忽略旧 run 的延迟事件；同步/恢复时扫描线程上所有未汇报终态 run，由 `(task_id, run_id, report_kind)` 主键幂等去重。
- **摘要兜底与项目同步**：正常完成且本回合未通过 `navigator__task_update` 设置 `resultSummary` 时，从本回合最后一条助手消息提取简洁兜底摘要；`thread.metadata-updated` 自动同步 `project_id`（scratch 项目映射为 `null`，保存为项目后更新为真实 `projectId`）。

### 可靠汇报 Outbox 消费者
- 独立 `reportConsumerLock`（与 `stopLock`、`scheduleLock`、线程投影锁完全解耦），按 `(taskId, runId, reportKind)` 确定性生成 `commandId` 与 `messageId`。
- 向原始 `originThreadId` 发送原生 `message.dispatch`（`createdBy: "agent"`、`creationSource: "server"`、`dispatchMode: { type: "queue_after_active" }`、`notification: { source: { kind: "system" }, outcome, summary, detail }`）。
- 收到 accepted 或 replayed 回执后在事务内写 `delivered_at` 并递增 `revision`（推送 `reportState: "delivered"`）；ACK 丢失崩溃重启后以同一 `commandId`/`messageId` 幂等重放，总主管只收到一次。
- 瞬态失败采用指数退避重试；原生永久拒绝（`OrchestratorCommandRejectedError`、`OrchestratorCommandPreviouslyRejectedError`、`OrchestratorCommandIdConflictError` 等）或原始总主管/原始对话已归档删除时停止无限重试、记录 `last_error` 并在卡片呈现 `reportState: "failed"`，严禁改投其他领航员。
- 原始总主管处于 `paused` 时保留待发报告（不计失败次数），恢复总主管后立即调用 `wakeReportConsumer()` 补发。

### 启动恢复顺序（Blueprint 5.3）与 Fail-Closed
`XtworkIm.layer` 初始化 `leaders`、`taskQueue`、`taskProjection`、`checkoutScheduler` 与 `workThreads`；若任一核心组件初始化失败，不吞错，而是注册失败恢复闭包使 `recoverRegisteredCoordinator({ required: true })` 直接 fail-closed 阻断 `startEffectWorker`。正常启动顺序严格执行：
1. 数据库迁移与缓存初始化完成（`routesReady`）
2. 原生运行与委托恢复完成（`serverRuntimeStartup`）
3. `taskProjection.startEventSubscription()` 安装事件订阅 + `taskProjection.reconcileAllBoundThreads()` 扫描全部已绑定工作线程（含 `done`）与待锚定总主管线程
4. `checkoutScheduler.recoverOnStartup()` 恢复/清理租约、补录待启动 outbox run 并执行 `schedule()`
5. 启用 `EffectOutbox` 租约领取门槛并唤醒执行器
6. `taskProjection.startReportConsumer()` 启动汇报 outbox 消费者与后台循环；作用域释放时统一中断全部光纤并清空 SSE 订阅者。

## 5. Slice 5：统一继续工作、`navigator__task_continue` 与 WorkCard HTTP/SSE

### 统一继续工作入口 `continueTask`
- 位于 `XtworkLeaderWorkThreads.ts`：`continueTask({ taskId, text, clientRequestId, caller }) => { taskId, threadId, runId, delivery: "steered" | "queued" | "started" }`。
- 严格校验调用者来源（桌面路径校验 `originThreadId`，`primary_navigator` 校验当前总主管专属线程与任务来源一致）、非空文本与 `clientRequestId`、执行领航员未归档、工作线程未归档/未删除且不处于 `stopping`。
- **审批硬隔离**：当工作线程存在未处理的原生审批 `runtimeRequest`（`command` / `file-read` / `file-change` / `permission` / `mcp-elicitation`）时，以 `WORK_THREAD_APPROVAL_REQUIRED`（HTTP 409）拒绝普通文本继续，禁止普通文本冒充审批。
- 使用 `(taskId, clientRequestId)` 确定性派生 `commandId` 与 `messageId` 保证重放幂等；允许对 `done`、`blocked`、`cancelled` 任务重新排队（不受旧版 `maxAttempts` 限制），仅重置当次运行结果与交付物字段，保留历史汇报 outbox。
- 复用原生 `message.dispatch`（`deliveryIntent: "auto"`、`dispatchMode: { type: "queue_after_active" }`）与 `CommandPolicy.resolveMessageDispatchIntent` 语义，精确返回 `steered`、`queued` 或 `started`。

### MCP 工具与完整权限矩阵
- 服务端模块：`overlay/files/apps/server/src/im/XtworkImMcp.ts`、`McpHttpServer.ts`
- 新增 `navigator__task_continue`（严格 schema 拒绝未知字段：`taskId`、`text`、`clientRequestId`），与全部 `navigator__*` / `im__*` 工具一样从通用 `tool_search` 候选中排除，并在 `McpHttpServer` 可见性层（`imToolAllowed`）与 handler 层（`runNavigatorTaskTool`）双重 fail-closed 执行权限矩阵：

| 调用者角色 | `workspace_list` | `task_dispatch` | `task_continue` | `task_status` | `task_update` |
| --- | --- | --- | --- | --- | --- |
| `primary_navigator`（本机当前总主管） | 授权交集 | 允许 | 仅原始派单 | 仅原始派单 | 禁止 |
| `work_thread`（读写工作线程） | 禁止 | 禁止 | 禁止 | 仅自身 | 仅自身当前 run |
| `read_only_work_thread`（只读工作线程） | 禁止 | 禁止 | 禁止 | 仅自身 | 仅自身当前 run |
| `specialist_navigator`（专项领航员） | 禁止 | 禁止 | 禁止 | 旧版自身范围 | 旧版规则 |
| `legacy_task_thread`（旧版任务线程） | 禁止 | 禁止 | 禁止 | 仅自身 | 旧版规则 |
| `ordinary` / `protected`（IM 私聊/群聊/派生保护线程） / `external` | 禁止 | 禁止 | 禁止 | 禁止 | 禁止 |

### WorkCard 协议、HTTP/SSE 路由与旧版路由归属校验
所有路径以 `/api/xtwork/im` 开头，强制要求 `desktop-bootstrap` bearer 与对应 read/operate scope：

| 方法与路径 | 行为 |
| --- | --- |
| `GET /threads/:id/navigator-cards` | 保留 `mentions` 与 `memoryReceipts`，新增 `tasks: WorkCard[]`（19 字段完整协议） |
| `GET /threads/:id/navigator-cards/events` | SSE 事件流（`snapshot`、`upsert`、`remove`、`heartbeat`）：先注册订阅再读快照，并发增量先缓冲并在快照后按 `revision` 单调去重合并，断线自动退订 |
| `POST /threads/:id/tasks/:taskId/continue` | 校验 `:id === task.originThreadId`，调用 `continueTask`，返回 `{ task, card, continuation }` |
| `POST /threads/:id/tasks/:taskId/stop` | 校验 `:id === task.originThreadId`，调用 `checkoutScheduler.stopTask` |
| `POST /threads/:id/tasks/:taskId/promote` | 校验 `:id === task.originThreadId`，调用 `promoteWorkThread`，返回 `{ projectId, threadId, task, card }` |

旧版 `/leaders/:id/tasks/:taskId/{wake,handoff,update,cancel}` 与 `PATCH`/`DELETE` 全部强制校验 `task.leaderId === leaderId`（跨领航员伪造返回 `403 TASK_FORBIDDEN`）；其中对工作线程调用 `/wake` 统一路由至 `continueTask`（派生确定性 `clientRequestId`），`/cancel` 与 `DELETE` 路由至 `checkoutScheduler.stopTask()`，`/handoff` 与 `PATCH` 明确以 409 拒绝。

## 6. Slice 6：无项目工作线程保存为项目（`promoteWorkThread`）

- 位于 `XtworkLeaderWorkThreads.ts`：`promoteWorkThread({ taskId, originThreadId })` 校验工作线程归属，拒绝仍在 `queued`/`in_progress` 或仍持有 `xtwork_leader_run_leases` 租约的任务（`409 WORK_THREAD_ACTIVE`），并委派至 `ScratchThreadPromotion.promote({ threadId: task.threadId })`。
- 原地保留 `threadId`、对话历史与独立 scratch 目录文件；重复调用幂等返回同一 `{ projectId, threadId }`。
- 事务更新 `xtwork_leader_tasks.project_id` 并递增 `revision`，提交后推送 SSE `upsert`（`isNoProject: false`、解析后的 `projectTitle`），并与原生 `thread.metadata-updated` 事件投影完全一致。

## 7. 验证命令

```sh
export PATH="/Users/mizu/Downloads/02-Projects/xtwork_v2/.build/node-host-26.13.1/bin:$PATH"
node scripts/prepare.mjs
cd .build/t3code/apps/server
pnpm run typecheck
pnpm exec vp test run \
  src/im/XtworkLeaderSlice1.test.ts \
  src/im/XtworkLeaderWorkThreads.test.ts \
  src/im/XtworkCheckoutScheduler.test.ts \
  src/im/XtworkLeaderTaskProjection.test.ts \
  src/im/XtworkImMcp.test.ts \
  src/im/XtworkImService.test.ts \
  src/im/XtworkPiReadOnly.test.ts \
  src/im/XtworkNavigatorTaskQueue.test.ts \
  src/im/XtworkImSecurity.test.ts \
  src/im/XtworkPhase3Guardrails.test.ts \
  src/im/XtworkNavigatorBotUpgrade.test.ts
pnpm exec vp test run src/im/XtworkLeaderTaskProjection.test.ts
pnpm exec vp test run src/im/XtworkCheckoutScheduler.test.ts
pnpm exec vp test run \
  src/orchestration-v2/EffectWorker.test.ts \
  src/orchestration-v2/ThreadLaunchService.test.ts \
  src/mcp/McpHttpServer.test.ts \
  src/serverRuntimeStartup.test.ts
cd ../../packages/provider-pi
pnpm exec vp test run src/server/xtworkReadOnly.test.ts src/server/mcpExtensionSource.test.ts
cd ../../../..
node scripts/check-all.mjs
node scripts/check-repo-invariants.mjs --diff 1dba247
```

## 8. 关联文档

- 旧版领航员后台任务队列（Phase 2）：[navigator-task-queue.md](./navigator-task-queue.md)
- 领航员记忆与跨对话提及（Phase 1）：[navigator-memory-and-mentions.md](./navigator-memory-and-mentions.md)
- 无项目独立工作区规范：[no-project-workspace.md](./no-project-workspace.md)
