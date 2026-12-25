# Chief Navigator V1 架构与实现（后端 Slices 1–6 & 前端 Phase A）

本文档记录 `xtwork_v2` 总主管（Chief Navigator）V1 完整后端 6 个切片与前端 Phase A 的架构设计与实现规范：总主管身份与安全迁移、真实工作线程派单与受控 MCP 工具、基于工作目录写锁的并发调度与 Pi 真只读模式、事件驱动投影与事务型汇报 outbox、双向继续工作与 WorkCard HTTP/SSE 协议、无项目工作线程原地保存为项目与完整权限矩阵，以及桌面端首次引导、内联工作卡片、引用回复与侧栏工作线程交互。

所有新增业务逻辑均落在 `overlay/files/apps/server/src/im/` 与 `overlay/files/apps/web/src/components/leader/`，上游接入通过最小补丁 `overlay/patches/067-chief-navigator-orchestration.patch` 完成，保持 `packages/contracts/src/rpc.ts`、`Orchestrator.ts` 与 `EventSink.ts` 零修改。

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
- `xtwork_leader_tasks` 事务内增量补齐 16 列：`origin_leader_id`、`origin_thread_id`、`origin_run_id`、`origin_request_message_id`、`origin_message_id`、`dispatch_group_id`、`dispatch_hash`、`workspace_mode`、`outcome_kind`、`waiting_reason`、`deliverables_json`、`last_synced_run_id`、`last_projected_seq`、`revision`、`launch_message_id`、`launch_cancelled_at`，以及唯一/查询索引 `ux_leader_work_thread`、`ix_leader_work_origin`、`ix_leader_work_group`；其中 `launch_message_id` 持久化首次派单初始消息 ID，`launch_cancelled_at` 作为不可变历史标记持久化启动前取消意图（不随新回合清空），并结合已有 `launch/stop:<taskId>` 停止汇报识别被取消的首跑；`enqueueRunLease` 在插入前复核运行终态，确保启动前取消与 Projection/Scheduler 并发到达及紧接重跑时绝不重授旧运行 `held` 或重复写入 `stopped` 汇报；同时创建按运行隔离的显式结果元数据表 `xtwork_leader_task_run_meta(task_id, run_id, outcome_kind, result_summary, blocked_reason, deliverables_json, updated_at)`，彻底隔离不同运行回合的 `needs_user`、摘要与交付物。
- 统一列清单与纯行水合函数 `hydrateRow`；`taskBindingByThread` 缓存仅在事务提交后通过 `registerTaskBindings` 更新。
- 旧版 `drainLeaderQueue` 与 `reconcileStaleTasks` 限定在 `origin_thread_id IS NULL`，新工作线程不再经过 `semaphoreForLeader`。

### 幂等派单与工作区规则
- `dispatchGroup` 从认证后的 MCP invocation 提取来源线程、运行和 provider session（`ProviderSessionManager` 在复用本地总主管与工作线程会话的每一回合都会刷新受信任的 MCP `runId` 绑定），强制要求来源为本机当前总主管的专属对话，并由服务端从活跃 run 读取 `originRequestMessageId = run.userMessageId`。
- 使用 `(origin, clientRequestId)` 确定性派生 `dispatch_group_id`、组内 `task_id`、`thread_id`、`launchCommandId` 与 `initialMessageId`；`dispatch_hash` 基于默认项目展开前的原始归一化输入计算，重放直接返回首次持久化的任务，同键不同内容返回 `DISPATCH_HASH_CONFLICT`。
- 批内逐项启动前先执行原子条件认领（跳过已取消项），启动前失败（scratch 不可用或 `ThreadLaunchService.launch` 失败）按 `run_id IS NULL` 与未停止状态原子结算 `blocked + failed` 并写入 `run_id = "launch/" + launchCommandId` 的 outbox 失败汇报（不因锚点迁移导致的 `revision` 递增而漏结算，也不伪造真实 T3 runId）；启动后按 `run_id` 与非停止状态条件更新，发射期间被取消时立即中止新启动 run。
- `assigneeLeaderId` 直接写入 `leader_id`，通过 `ThreadLaunchService.launch` 启动真实顶层线程，无额外交接线程。
- 真实项目校验总主管与执行领航员的 `awarenessScope` 交集，不存在或无权时明确失败；无项目调用 `ensureScratchProject` 与 `folderForThread` 分配独立目录，若返回 `Option.none()` 则立即失败，禁止退回共享 scratch 根目录。

## 3. Slice 3：Checkout 写锁调度、Pi 真只读模式与可验证停止

### 按 Checkout 写锁调度器
- 服务端模块：`overlay/files/apps/server/src/im/XtworkCheckoutScheduler.ts`、零依赖门控叶子模块 `overlay/files/apps/server/src/im/XtworkCheckoutLeaseGate.ts`
- 新增租约表 `xtwork_leader_run_leases` 及唯一索引 `ux_leader_slot`（全局 1..3 后台槽位）、`ux_leader_writer`（同一 checkout 仅允许一个在途工作线程写入）、`ix_leader_checkout`。
- 目录身份由服务端结合 `ProjectionStoreV2`、`orchestrator.getThreadShell()` 与 `ProjectService` 计算：真实 Git 仓库及子目录经 `realpath` 解析到所属 Git worktree 顶层目录（不同 worktree 独立并行，同 checkout 不同子目录与符号链接共享写锁）；普通目录使用 `realpath`；无项目工作线程以独立 scratch 文件夹为身份，彼此并行；目录解析失败保持 `waiting`（`unresolved:` 键与 `waiting_reason = 'preparing'`）并随调度/扫描自动重试。
- 全局最多 3 个工作线程并发槽位（`slot` 1..3）；普通用户线程 `task_id IS NULL, slot IS NULL`，不消耗后台槽位且彼此保持原有并行；同一 checkout 下工作线程写入与其他工作线程写入及活跃用户线程双向互斥，只读工作线程可与写入并行；按 `ticket ASC` 扫描跳过被阻塞目录，不造成队头阻塞。严格启动恢复要求每个运行中/等待中的活跃用户线程必须解析真实工作目录并升级至 `held`（含已存在的 `unresolved:` 等待租约），若无法解析则直接阻断恢复且不开启领取门禁；运行时 `schedule()` 优先重解并晋升用户线程租约，且在存在任意未解析 `unresolved:` 用户租约期间禁止准入任何后台写任务。

### EffectOutbox 领取门槛与真只读模式
- `EffectOutbox.claimableCandidatePredicate`（`claimNext` 与 `nextClaimableAt` 共用）在协调器启用后要求 `provider-turn.start` 与 `provider-turn.restart` 必须匹配 `xtwork_leader_run_leases.state = 'held'`；中断、审批与清理类 effect 不受阻。
- 只读工作线程在 `ProviderTurnStartService` 启动前复核领航员状态、`awarenessScope` 与只读 provider 能力（仅允许内置 Pi）；Pi 适配器与扩展在 `XTWORK_READONLY_WORK_THREAD=1` 下仅激活 `read,grep,find,ls` 与 `navigator__task_status`、`navigator__task_update`，硬阻断所有写入与递归工具。

### 可验证超时与停止
- 默认 15 分钟执行超时从 `admitted_at` 起算（排队不计入）。
- 超时或用户停止均严格绑定具体 `runId`：将目标租约置为 `stopping` 并标记 `waiting_reason = 'stopping'`（若该任务或 `(task_id, run_id)` 已经终态结算则绝不覆写回 `in_progress/stopping`），发送 `run.interrupt`；宽限期内未确认停止时携带明确 `runId` 调用 `ThreadManagementService.forceStopThread`；仅在正向确认目标 run 与所有关联 provider turn 均已终态后，才在同一 SQLite 事务内检查 `(task_id, run_id)` 及启动前取消汇报尚未提交并原子结算任务状态（已终态结算时仅清理残留 `stopping` 状态而不覆写权威终态，SQL 条件限定 `run_id = target OR run_id IS NULL` 绝不覆盖后续新 run）、清理未投递的 `needs_user`、写入单份 `failed`（超时）或 `stopped`（用户停止）汇报 outbox 并释放租约。已停止任务通过 `continueTask` 或直接发消息启动的新 run 不再被旧停止状态打断，且启动新 run 时自动清空旧回合展示摘要与交付物。事务提交后再触发 SSE 推送、唤醒汇报消费者并执行下一轮调度（释放 `stopLock` 后再调 `schedule()`，严格无锁嵌套）。

## 4. Slice 4：事件投影、两阶段锚定与事务型汇报 Outbox

### 事务型汇报 Outbox 表
- 服务端模块：`overlay/files/apps/server/src/im/XtworkLeaderTaskProjection.ts`
- 在 `sql.withTransaction` 内创建 `xtwork_leader_task_reports`（主键 `(task_id, run_id, report_kind)`，含事务内幂等迁移列 `payload_version INTEGER NOT NULL DEFAULT 1`，限制 `report_kind IN ('completed','needs_user','failed','stopped')` 与 `json_valid(payload_json)`）及部分索引 `ix_leader_report_due(next_attempt_at, created_at) WHERE delivered_at IS NULL AND superseded_at IS NULL`。同 run 未投递 `needs_user` 负载发生变化时原子覆盖 `payload_json` 并递增 `payload_version`。
- `payload_json` 保存单次运行的不可变结果快照：`title`、`assigneeLeaderId`、`assigneeName`、`summary`、`deliverables`、`blockedReason`、`workThreadId`、`projectId`、`projectTitle`、`outcomeKind`、`runId`。

### 两阶段 `origin_message_id` 锚定
- 派单时写入 `origin_run_id` 与 `origin_request_message_id = run.userMessageId`，`origin_message_id` 初始为 `NULL`；此时 `WorkCard.originMessageId` 回退锚定到 `origin_request_message_id`。
- 当总主管线程的 `origin_run_id` 在 `turnItems` 中出现已完成且非流式的正式 `assistant_message`（`status === "completed"`、`streaming !== true`，且排除 `commentary` 与 `partial_answer` 草稿，优先 `final_answer`）时，在单事务中将该回合派发的整组任务 `origin_message_id` 一次性迁移并递增 `revision`，提交后向 SSE 推送 `upsert`。流式草稿绝不会提前锁定锚点。
- 若 `origin_run_id` 到达终态仍无正式 `assistant_message`：无论 run 是否终态均绝不锚定 `streaming === true`、`commentary` 或 `partial_answer` 草稿；存在流式草稿时保持 `origin_message_id = NULL`（卡片回退展示 `origin_request_message_id`），无草稿时回退至 `origin_request_message_id`，且后续一旦正式完成态 `final_answer` 到达仍允许平滑迁移至正式回复消息。

### 工作线程状态机与事件投影规则
订阅 `OrchestratorV2.streamStoredEventsFrom`（按全局事件序号断点续传）或回退订阅 `OrchestratorV2.streamDomainEvents`（覆盖 `run.created`、`run.updated`、`provider-turn.updated`、`runtime-request.updated`、`message.updated`、`turn-item.updated`、`thread.metadata-updated`、`thread.archived`、`thread.deleted`），按 `threadId` 合并突发事件、同线程串行、跨线程并行；每次启动及重连均严格先订阅新事件流并缓冲期间事件，再全量补偿扫描并配合连接后延迟补扫与周期巡检，彻底消除异步 `latestSequence()` 初始化与重连漏事件窗口。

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
- **单调快照序号与单次终态结算保护**：读取 `ProjectionStoreV2.getThreadSnapshot(threadId)`，若 `snapshotSequence < last_projected_seq` 则直接忽略过期快照；每个 `(task_id, run_id)` 严格只允许一份权威终态汇报（`completed`/`failed`/`stopped`），超时或停止与 `completed` 并发竞态时已提交终态不可被翻转，`onTodoSync` 最多触发一次，且任何终态/停止转换都会同步将未投递的 `needs_user` 标为 `superseded_at`。
- **按运行隔离元数据与多回合扫描**：同时存在执行中与排队中的未来 run 时优先展示执行中 run；显式 `navigator__task_update` 写入 `xtwork_leader_task_run_meta(task_id, run_id)`，每回合严格按自身 `run_id` 取用摘要、问题与交付物，重做不继承旧交付物、未来排队 run 也不丢失旧运行显式交付物；同步/恢复时按 run 顺序扫描所有未汇报终态 run，由 `(task_id, run_id, report_kind)` 与终态唯一性守卫幂等去重。
- **摘要兜底与项目同步**：正常完成且本回合未通过 `navigator__task_update` 设置 `resultSummary` 时，从本回合最后一条助手消息提取简洁兜底摘要；`thread.metadata-updated` 自动同步 `project_id`（scratch 项目映射为 `null`，保存为项目后更新为真实 `projectId`）。

### 可靠汇报 Outbox 消费者
- 独立 `reportConsumerLock`（与 `stopLock`、`scheduleLock`、线程投影锁完全解耦），在调用 `orchestrator.dispatch` 前重新读取完整最新行（含 `payload_json` 与 `payload_version`）并基于最新负载构造派发文本与确定性 `commandId`/`messageId`（`needs_user` 在版本递增时自动派生新 ID），更新 `delivered_at` 及重试/失败状态均校验 `payload_version` 与 `payload_json` 一致，防止发送旧审批或误 ACK 已被替换的新问题。
- 向原始 `originThreadId` 发送原生 `message.dispatch`（`createdBy: "agent"`、`creationSource: "server"`、`dispatchMode: { type: "queue_after_active" }`、`notification: { source: { kind: "system" }, outcome, summary, detail }`）。
- 收到 accepted 或 replayed 回执后在事务内写 `delivered_at` 并递增 `revision`（推送 `reportState: "delivered"`）；ACK 丢失崩溃重启后以同一 `commandId`/`messageId` 幂等重放，总主管只收到一次。
- 瞬态失败（含领航员查询、任务查询或线程查询瞬态异常）采用指数退避重试，绝不误标永久失败；仅在确认领航员/原始对话已归档或删除、或收到原生永久拒绝（`OrchestratorCommandRejectedError`、`OrchestratorCommandPreviouslyRejectedError`、`OrchestratorCommandIdConflictError` 等）时停止重试、记录 `last_error` 并在卡片呈现 `reportState: "failed"`，严禁改投其他领航员。`computeReportState` 优先匹配当前/最近同步 `run_id` 并以 `(created_at DESC, rowid DESC)` 稳定打破同时间戳平局。
- 原始总主管处于 `paused` 时保留待发报告（不计失败次数），恢复总主管后立即调用 `wakeReportConsumer()` 补发。

### 启动恢复顺序（Blueprint 5.3）与 Fail-Closed
`XtworkIm.layer` 初始化 `leaders`、`taskQueue`、`taskProjection`、`checkoutScheduler` 与 `workThreads`；若任一核心组件初始化失败，不吞错，而是注册失败恢复闭包使 `recoverRegisteredCoordinator({ required: true })` 直接 fail-closed 阻断 `startEffectWorker`。正常启动顺序在严格恢复围栏（`beginStartupRecovery` 禁止期间一切 `schedule()` 准入）内执行，任一步骤发生快照读取、报告写入或表结构异常均直接失败并回滚关闭门禁：
1. 数据库迁移与缓存初始化完成（`routesReady`）
2. 原生运行与委托恢复完成（`serverRuntimeStartup`）
3. `checkoutScheduler.beginStartupRecovery()` 开启启动恢复围栏，并先调用 `recoverActiveUserLeases({ strict: true })` 恢复全部活跃用户线程的 `held` 租约
4. `taskProjection.startEventSubscription({ deferDrain: true })` 先安装实时事件订阅（暂存期间事件）+ `taskProjection.reconcileAllBoundThreads({ strict: true })` 校验报告表结构并严格扫描全部已绑定工作线程（含 `done`）与待锚定总主管线程
5. `checkoutScheduler.recoverOnStartup({ strict: true, releaseRecoveryFence: true })` 清理陈旧/停止中租约、补录待启动 outbox run、解除围栏后执行唯一一次 `schedule()`，随后启用 `EffectOutbox` 租约领取门槛并唤醒执行器
6. `taskProjection.enableEventDrain()` 释放启动期间缓冲事件 + `taskProjection.startReportConsumer({ strict: true })` 启动汇报 outbox 消费者与后台循环；作用域释放或恢复失败时统一中断全部光纤并主动结束所有 SSE 连接。

## 5. Slice 5：统一继续工作、`navigator__task_continue` 与 WorkCard HTTP/SSE

### 统一继续工作入口 `continueTask`
- 位于 `XtworkLeaderWorkThreads.ts`：`continueTask({ taskId, text, clientRequestId, caller }) => { taskId, threadId, runId, delivery: "steered" | "queued" | "started", replayed }`。
- 新增幂等记录表 `xtwork_leader_task_continuations(task_id, client_request_id, text_hash, command_id, message_id, run_id, delivery, status, created_at)`（含事务内幂等迁移列 `status TEXT NOT NULL DEFAULT 'accepted' CHECK(status IN ('pending','accepted'))`）：在调用 `orchestrator.dispatch` 前先原子写入 `status = 'pending'` 预占记录锁定 `text_hash`，普通派发前失败自动清理该预占不污染 `clientRequestId`，派发成功后晋升为 `status = 'accepted'`；即使派发后本地写回失败且消息回查失败，不同文本仍被 `409 CONTINUE_HASH_CONFLICT` 拦截，相同文本重放则复用同一 `commandId`/`messageId` 幂等完成。
- 严格校验调用者来源（桌面路径校验 `originThreadId`，`primary_navigator` 校验当前总主管专属线程与任务来源一致）、非空文本与 `clientRequestId`、执行领航员未归档、工作线程未归档/未删除且不处于 `stopping`。
- **审批硬隔离（Fail-Closed）**：当工作线程存在未处理的原生审批 `runtimeRequest`（`command` / `file-read` / `file-change` / `permission` / `mcp-elicitation`）时，以 `WORK_THREAD_APPROVAL_REQUIRED`（HTTP 409）拒绝普通文本继续；若快照与记录均读取失败，则 fail-closed 返回 `503 WORK_THREAD_STATE_UNAVAILABLE`，绝不放行普通文本。
- 使用 `(taskId, clientRequestId)` 确定性派生 `commandId` 与 `messageId` 保证重放幂等；允许对 `done`、`blocked`、`cancelled` 任务重新排队（不受旧版 `maxAttempts` 限制），仅在 `last_projected_seq` 未前进且目标 run 尚未终态结算时才条件写入乐观状态（防止延迟返回覆盖更新的投影），并保留历史汇报 outbox。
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
| `GET /threads/:id/navigator-cards/events` | SSE 事件流（`snapshot`、`upsert`、`remove`、`heartbeat`）：先注册按 `taskId` 合并的增量缓冲再读快照，始终先发出 `snapshot` 首帧及缓冲增量后再启动心跳（慢快照绝不先发心跳），`shutdown()` 即使发生在慢快照期间也能立即中止且零残余心跳，按 `(revision, kind)` 统一状态表确保与快照同 revision 的缓冲 `remove` 精确发送一次并抑制重复 `remove` |
| `POST /threads/:id/tasks/:taskId/continue` | 校验 `:id === task.originThreadId`，调用 `continueTask`，返回 `{ task, card, continuation }` |
| `POST /threads/:id/tasks/:taskId/stop` | 校验 `:id === task.originThreadId`，调用 `checkoutScheduler.stopTask` |
| `POST /threads/:id/tasks/:taskId/promote` | 校验 `:id === task.originThreadId`，调用 `promoteWorkThread`，返回 `{ projectId, threadId, task, card }` |

旧版 `/leaders/:id/tasks/:taskId/{wake,handoff,update,cancel}` 与 `PATCH`/`DELETE` 全部强制校验 `task.leaderId === leaderId`（跨领航员伪造返回 `403 TASK_FORBIDDEN`）；其中对工作线程调用 `/wake` 统一路由至 `continueTask`（派生确定性 `clientRequestId`），`/cancel` 与 `DELETE` 路由至 `checkoutScheduler.stopTask()`，`/handoff` 与 `PATCH` 明确以 409 拒绝。

## 6. Slice 6：无项目工作线程保存为项目（`promoteWorkThread`）

- 位于 `XtworkLeaderWorkThreads.ts`：`promoteWorkThread({ taskId, originThreadId })` 校验工作线程归属，拒绝仍在 `queued`/`in_progress` 或仍持有 `xtwork_leader_run_leases` 租约的任务（`409 WORK_THREAD_ACTIVE`），并委派至 `ScratchThreadPromotion.promote({ threadId: task.threadId })`。
- 原地保留 `threadId`、对话历史与独立 scratch 目录文件；重复调用幂等返回同一 `{ projectId, threadId }`。
- 事务更新 `xtwork_leader_tasks.project_id` 并递增 `revision`，提交后推送 SSE `upsert`（`isNoProject: false`、解析后的 `projectTitle`），并与原生 `thread.metadata-updated` 事件投影完全一致。

## 7. 前端 Phase A：WorkCard Store、首次引导门禁、内联卡片与引用回复

所有前端业务逻辑与 UI 组件位于 `overlay/files/apps/web/src/components/leader/`，仅在 `overlay/patches/067-chief-navigator-orchestration.patch` 中为 8 个上游 Web 文件添加薄挂载点（`routes/__root.tsx`、`Sidebar.tsx`、`SidebarThreadRow.tsx`、`ChatView.tsx`、`MessagesTimeline.tsx`、`ChatComposer.tsx`、`useComposerSend.ts`、`hooks/useThreadActionMenu.ts`）。

### 7.1 WorkCard SSE Store 与目录状态
- `leaderTypes.ts`：扩展 `LeaderProfile.defaultProjectId`、`NavigatorThreadCardsResponse.tasks`，新增 `WorkCard`、`WorkCardSseEvent`、`PrimaryLeaderResponse`、`CreatePrimaryLeaderResponse`、`ContinueWorkTaskResponse`、`PromoteWorkThreadResponse`、`StopWorkTaskResponse`、`DispatchedWorkThreadSummary` 及保留 `status`/`code` 的 `leaderApiRequest`；HTTP 200 响应严格校验正文读取与 JSON 解析（不再静默吞掉流中止或截断正文，仅 204/205 或显式空响应放行）。
- `leaderDirectoryStore.ts`：追踪 `primaryLeaderId`、`onboardingRequired`、`workTasksLoaded` 与 `workTaskByThreadId`（提供 `WORK_THREAD_ID_PREFIX = "xtwork-work-"`、`isPrimaryDesktopEnvironment`、`canPromoteThreadToNavigator`、`fetchPrimaryLeaderState`、`setPrimaryLeaderState`、`fetchDispatchedWorkThreads`、`upsertWorkThreadMeta`、`removeWorkThreadMeta`、`getWorkThreadMeta`、`isDispatchedWorkThread`、`useDispatchedWorkThreadMeta`）；仅显式 SSE `remove` 写入 `removedRevisionByTaskId` 墓碑（空快照替换不再污染同版本恢复），并结合 `xtwork-work-` 前缀识别超出 100 条窗口的历史派发工作线程。
- `leaderWorkCardsStore.ts`：
  - 严格按 `(environmentId, originThreadId)` 隔离连接、卡片与引用回复状态，并通过 `isPrimaryDesktopEnvironment` 门控仅在桌面端本机主环境打开 SSE 与调用本机 HTTP 接口（远端环境零本地 SSE/变更调用与零卡片叠加）。
  - 使用单调 `generation` 代际令牌与 `AbortController` 同步取消在途 `fetch` 和重连退避 `sleep`，在退避期间释放并立即重订阅时严格保持单连接、零连接泄漏。
  - 严格执行 `revision` 单调性（低版本 `upsert`/`remove` 被拒绝；同版本 `remove` 优先于 `upsert`，不会复活已删除卡片）。
  - 按 `originMessageId` 建立稳定引用索引及细粒度消息监听器（`useMessageWorkCards`），两阶段锚点迁移时仅通知受影响的消息行，无关消息零重渲染。
  - 管理按 `(environmentId, originThreadId)` 隔离且带单调 `quoteInstanceId` 的引用回复状态（`ActiveReplyQuote`、`setReplyQuote`、`clearReplyQuote`、`useActiveReplyQuote`、`setReplyQuoteError`）并封装 `continueWorkTask`、`stopWorkTask`、`promoteWorkThread` 变更调用。

### 7.2 首次总主管引导门禁与侧栏交互
- `ChiefNavigatorOnboardingGate.tsx`：挂载于 `routes/__root.tsx` 的桌面端认证后壳层内，调用 `GET /api/xtwork/im/leaders/primary`：
  - 老用户（`onboardingRequired === false`）零闪烁直接放行。
  - 全新安装（`onboardingRequired === true`）展示居中气泡与毛绒小瞳欢迎页（`XtworkOnboardingScreen`），支持第 0 帧直接输入与添加附件、连接模型、导入旧版对话，以及通过「自定义小瞳」（`XtworkChiefPersonalizeDialog`）修改头像、名称、职责预设与默认项目（默认“无项目”，排除内部 scratch 项目）。
  - 使用表单级持久化 `clientRequestId` 调用 `POST /api/xtwork/im/leaders/primary`，瞬态建线程失败重试严格幂等不重复创建领航员；若重放返回的 `leader` 与用户重试前修改的 `name`/`avatar`/`role`/`defaultProjectId` 不一致，则自动先调用 `PATCH /api/xtwork/im/leaders/:id` 同步用户修改（失败时停留在表单报错不丢编辑），全部完成后更新目录状态、派发 `xtwork:leaders-changed` 并直接跳转至总主管专属对话。
- `LeaderSidebarSlot.tsx` & `LeaderSupervisoryBar.tsx`：
  - 总主管始终置顶（index 0）并展示“总主管 / Chief”徽标；当领航员列表加载完成且为空时保留清晰的领航员区块与“创建总主管”入口按钮，点击即可打开首位创建表单。
  - 非总主管活跃领航员支持“设为总主管”（`PATCH /leaders/primary`），领航员创建表单与行内/设置面板均支持配置 `defaultProjectId`（`PATCH /leaders/:id`）；当尚未存在领航员时侧栏新建表单走幂等 `POST /leaders/primary` 并在重放字段差异时自动 `PATCH` 补齐。
  - 领航员完成流光与感叹号贴纸提醒（`navigatorAvatarModel.ts` + `leaderDirectoryStore.ts` + `LeaderSidebarSlot.tsx` + `XtworkLeaderAwareness.ts`）：统一覆盖「领航员自身专属对话完成」与「领航员下属工作会话完成」两条成功完成路径，并通过服务端 `excludeThreadIds` 与前端归属过滤保证多个 `all_local` 领航员之间严格隔离；未查看时在卡片圆角边缘沿用一束淡色流光绕行 2 圈后安静停止并保留浅色描边 + 头像旁真实手绘 `exclamation-mark` 贴纸（同步加入 `curatedStickers.mjs` 41 枚贴纸池，不影响用户既有选择），直到用户打开对应领航员/工作线程或 `lastVisitedAt` 覆盖后消除；前台正在查看对应对话时仅给 1 圈短暂轻扫反馈后自动收口，后台选中不误清、连续新完成不吞事件，首屏旧数据/重渲染/重连/失败/取消不假报，保留状态点、忙碌、失败与审批优先提示，并完整适配 `prefers-reduced-motion` 与 `forced-colors`。
- `leaderSidebarWorkThreads.tsx` + `Sidebar.tsx` + `SidebarThreadRow.tsx` + `hooks/useThreadActionMenu.ts`：
  - 派发工作线程仅在所属项目或“无项目”下出现一次，不重复出现在领航员区；徽标与折叠逻辑均严格限定于本机主环境。
  - 侧栏行渲染柔和的派发来源图标及悬停提示（展示派发总主管与执行领航员名称、只读标识）。
  - 单项目下超过 3 条派发工作线程时按实际隐藏条数（`totalDispatched - visibleDispatched`）折叠，在平铺模式与文件夹模式下将同一份折叠后可见列表同时用于渲染与 Shift 范围选择/批量删除（并自动清理被折叠线程的幽灵选中），且仅在 `hiddenCount > 0` 或折叠后确实可隐藏线程时显示切换按钮（绝不出现 `+0 更多派发对话`）。
  - 侧栏右键菜单与对话顶部菜单（`useThreadActionMenu.ts`）统一通过 `canPromoteThreadToNavigator` 门控：工作线程目录尚未加载完成前（`!workTasksLoaded`）、已识别派发工作线程或非本机主环境线程均隐藏“转为领航员”。
  - 运行中分组可见性（`overlay/files/apps/web/src/components/sidebar/workingShelfAutoReveal.ts` + `overlay/patches/097-sidebar-working-shelf-auto-reveal.patch`）：新配置下 `t3code:sidebar:working-expanded` 默认展开（`true`），总主管通过 `navigator__dispatch_work`、`mcp__t3-code__create_threads` 或 `t3_thread_launch` 新开顶层运行中对话时标题立即可见，且留在当前对话不抢焦点；手动折叠后仅保留路由当前行，并在同一任务流式更新、旧任务状态回流、重排、搜索/项目范围切换与断线重连时保持折叠；仅当工作区活跃且出现真正不同的新顶层运行中对话（含先建线程再启动的两步路径）时临时一次露出，转入已收尾或关闭运行中分组/委派隐藏均严格遵守现有分区与权限。

### 7.3 内联工作卡片（Spatial Tile）、引用回复与远端隔离
- `LeaderWorkCardsContext.tsx`（挂载于 `ChatView.tsx`）：仅在桌面端本机主环境的领航员/总主管服务端对话激活 SSE 订阅，并在切换对话或卸载时通过 `clearReplyQuoteForRouteExit` 释放流并标记自动路由清理（与用户主动 `×`/Esc 取消及切换新引用严格区分）。
- `LeaderInlineWorkCards.tsx` + `leaderSpatialTile.css`（采用选定的 **Spatial Tile** 视觉体系，挂载于 `MessagesTimeline.tsx` 已测量的消息行内部）：
  - 普通消息无卡片或非本机主环境时返回 `null`（零布局偏移），卡片严格以 `card.taskId` 为 React key。
  - 基于 `color-mix` 适配小瞳全部明/暗主题色板，按状态映射淡语义底色与边框（`active`、`waiting`、`attention`、`done`、`failed`、`stopped`），左侧采用固定 `26×26` 顶部对齐状态徽章（零 `width`/`height`/`padding` 布局动画）。
  - 完整呈现状态/等待原因（`进行中`、`等待同目录写入`、`等待并发名额`、`领航员已暂停`、`准备中`、`等待审批`、`需要你`、`正在停止`、`已完成`、`已停止`、`执行失败`）、执行领航员、项目/无项目标签、只读标识、摘要/阻塞原因、中段截断交付物路径（`formatDeliverableLabel`）与汇报状态。
  - 「需要你 / 等待审批」以 `180ms cubic-bezier(0.23, 1, 0.32, 1)` 可中断 `grid-template-rows` 展开独立决策盒（原生审批态突出「前往审批」）；「已完成」自动收拢为紧凑摘要行并对隐藏正文区加 `inert` 阻断键盘焦点穿透；单条消息超过 3 张卡片时折叠其余卡片，并在折叠按钮上用等宽数字提示未展开区内的「需处理」数量。
  - 通过 `@container (max-width: 460px)` 适配极窄列（320px 零横向溢出、零按钮裁切、零孤立分隔符），所有悬停态门控在 `@media (hover: hover) and (pointer: fine)` 内，并在 `@media (prefers-reduced-motion: reduce)` 下移除位移与旋转动画。
  - 接入全部真实动作：`打开` / `前往审批`、`回复`（设置引用条并聚焦输入框）、`停止`（活跃/等待态）与 `保存为项目`（非运行中无项目工作线程）。
- `LeaderReplyQuoteBar.tsx`（挂载于 `ChatComposer.tsx` 输入框上方）与 `useLeaderComposerIntercept.ts`（接入 `useComposerSend.ts`）：
  - 展示 `↩ 回复「任务标题」 · 执行者`、快捷打开、关闭按钮 `×` 及内联错误提示；采用 `@starting-style` 可中断入场过渡；`Escape` 仅在引用条激活时清除引用。
  - V1 引用回复仅在本机主环境且不存在已展示原生审批（`shownPendingApprovalIds.length === 0`）、非待回答用户输入（`answeringQuestion`）、非排队消息编辑（`queuedRunEdit.isEditing`）与非直接批注（`directAnnotation`）时拦截纯文本；原生审批反馈/拒绝始终走原生审批链路；携带附件时拦截并弹出纯文本提示，完整保留附件、草稿与引用条。
  - 按 `(environmentId, originThreadId)` 串行防重入阻断在途双击重复发送，按 `(environmentId, originThreadId, taskId, quoteInstanceId)` 校验回执；仅当引用仍匹配或由路由退出自动清理（`consumeRouteClearedReplyQuote`）时才返回 `clearComposer: true`，确保同文切换引用 B 或主动取消均不误清草稿，而发送中切走线程后原线程草稿仍能准确清理。
- 远端环境全链路隔离：`LeaderSupervisoryBar`、`ChatView`、`LeaderThreadCards`、`LeaderComposerBanner`、`useLeaderMentions`（`useComposerMenuItems.ts`）、`interceptLeaderComposerSend` 与 `Sidebar` 激活路由折叠逻辑均通过 `isPrimaryDesktopEnvironment` 严格门控，远端环境即便发生 `threadId` 碰撞也保持 0 次本地接口请求、0 次本地数据写入。

### 7.4 UI 验收截图
- 首次创建总主管引导页：[chief-navigator-onboarding.png](./screenshots/chief-navigator-onboarding.png)
- Spatial Tile 亮色卡片与引用回复栏：[chief-navigator-spatial-tile-light.png](./screenshots/chief-navigator-spatial-tile-light.png)
- Spatial Tile 暗色五态全展开：[chief-navigator-spatial-tile-dark.png](./screenshots/chief-navigator-spatial-tile-dark.png)
- 320px 极端文案压测验证：[chief-navigator-spatial-tile-narrow-320.png](./screenshots/chief-navigator-spatial-tile-narrow-320.png)

## 8. 验证命令

```sh
export PATH="$PWD/.build/node-host-26.13.1/bin:$PATH"
node scripts/prepare.mjs
cd .build/t3code/apps/web
pnpm exec vp run typecheck
pnpm exec vp test run --project unit src/components/leader src/hooks/useThreadActionMenu.test.ts
pnpm exec vp test run --project browser --maxWorkers=3 \
  src/components/leader \
  src/components/Sidebar.browser.test.tsx \
  src/components/sidebar/SidebarThreadRow.desktop.browser.test.tsx \
  src/components/ChatView.desktop.browser.test.tsx \
  src/components/WindowsMyGoTitlebar.browser.test.tsx
cd ../server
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
pnpm exec vp test run \
  src/orchestration-v2/EffectWorker.test.ts \
  src/orchestration-v2/ThreadLaunchService.test.ts \
  src/mcp/McpHttpServer.test.ts \
  src/serverRuntimeStartup.test.ts
cd ../../packages/provider-pi
pnpm exec vp test run src/server/xtworkReadOnly.test.ts src/server/mcpExtensionSource.test.ts
cd ../../../..
node scripts/check-all.mjs
cd plugin-host && go vet ./... && go test -race ./...
cd ../shell && go vet ./... && go test ./...
cd ..
node scripts/check-repo-invariants.mjs --diff origin/main
```

## 9. 关联文档

- 旧版领航员后台任务队列（Phase 2）：[navigator-task-queue.md](./navigator-task-queue.md)
- 领航员记忆与跨对话提及（Phase 1）：[navigator-memory-and-mentions.md](./navigator-memory-and-mentions.md)
- 无项目独立工作区规范：[no-project-workspace.md](./no-project-workspace.md)
