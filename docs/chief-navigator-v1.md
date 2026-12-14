# Chief Navigator V1 后端架构（Slices 1–3）

本文档记录 `xtwork_v2` 总主管（Chief Navigator）V1 后端前三个核心切片的设计与实现：总主管身份与安全迁移、真实工作线程派单与受控 MCP 工具、以及基于工作目录写锁的并发调度、Pi 真只读模式与可验证停止机制。

所有新增业务逻辑均落在 `overlay/files/`，上游接入通过单个最小补丁 `overlay/patches/067-chief-navigator-orchestration.patch` 完成，保持 `packages/contracts/src/rpc.ts`、`Orchestrator.ts` 与 `EventSink.ts` 零修改。

## 1. Slice 1：总主管身份与安全迁移

### 数据表与幂等迁移
- 服务端模块：`overlay/files/apps/server/src/im/XtworkLeaderStore.ts`
- 新增单行配置表 `xtwork_leader_settings(id INTEGER PRIMARY KEY CHECK(id = 1), primary_leader_id TEXT, primary_request_id TEXT)`，并在 `xtwork_leaders` 中通过事务内 `PRAGMA table_info` 幂等补齐 `default_project_id TEXT`。
- **老库无损升级**：若库中已有未归档领航员，优先将 `leader-default`（或最早创建的活跃领航员）回填为 `primary_leader_id`（`ON CONFLICT(id) DO NOTHING`，重复迁移不覆盖用户已选总主管），原有领航员、记忆、线程、IM 绑定 epoch 与暂停版本完全保留。
- **新库不再隐式建人**：移除启动、列表与概览路径中的隐式 `ensureDefaultLeader()` 调用；未创建总主管时，IM 绑定请求以 `PRIMARY_LEADER_REQUIRED` 拒绝，`GET /api/xtwork/im/connections` 保留未绑定连接并显式返回 `PRIMARY_LEADER_REQUIRED` 引导字段；禁止归档当前总主管（`PRIMARY_LEADER_ARCHIVE_FORBIDDEN`）或仍存在活跃工作线程/租约的领航员（`LEADER_HAS_ACTIVE_WORK_TASKS`）。

### 桌面端 HTTP 接口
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
- 旧版 `drainLeaderQueue` 与 `reconcileStaleTasks` 限定在 `origin_thread_id IS NULL`，新工作线程不再经过 `semaphoreForLeader`；旧版任务面板 `cancel`/`DELETE` 对新工作线程统一路由至 `checkoutScheduler.stopTask()`，而旧版 `wake`（`WORK_THREAD_WAKE_FORBIDDEN`）、`handoff`（`WORK_THREAD_HANDOFF_FORBIDDEN`）与 `PATCH` 状态覆写（`WORK_THREAD_UPDATE_FORBIDDEN`）对新工作线程一律明确拒绝。

### 幂等派单与工作区规则
- `dispatchGroup` 从认证后的 MCP invocation 提取来源线程、运行和 provider session（`ProviderSessionManager` 在复用本地总主管与工作线程会话的每一回合都会刷新受信任的 MCP `runId` 绑定），强制要求来源为本机当前总主管的专属对话，并由服务端从活跃 run 读取 `originRequestMessageId = run.userMessageId`。
- 使用 `(origin, clientRequestId)` 确定性派生 `dispatch_group_id`、组内 `task_id`、`thread_id`、`commandId` 与 `messageId`；`dispatch_hash` 基于默认项目展开前的原始归一化输入计算，重放直接返回首次持久化的任务（不因后续更改 `defaultProjectId` 误报 `DISPATCH_HASH_CONFLICT`），同键不同内容拒绝冲突。
- 批内逐项启动前先执行原子条件认领（跳过已取消项），启动后按 `revision` 与非停止状态条件更新，既不覆写调度器已写入的等待原因，也会在发射期间被取消时立即中止新启动 run；单个 scratch 分配失败仅将该项记为 `blocked + failed` 而不中断批内后续有效项目项。
- `assigneeLeaderId` 直接写入 `leader_id`，通过 `ThreadLaunchService.launch` 启动真实顶层线程，无额外交接线程。
- 真实项目校验总主管与执行领航员的 `awarenessScope` 交集，不存在或无权时明确失败，不静默回退无项目；无项目调用 `ensureScratchProject` 与 `folderForThread` 分配独立目录，若返回 `Option.none()` 则立即失败，禁止退回共享 scratch 根目录。

### MCP 工具与权限矩阵
- 服务端模块：`overlay/files/apps/server/src/im/XtworkImMcp.ts`、上游补丁 `apps/server/src/mcp/McpHttpServer.ts`
- 新增 `navigator__workspace_list`、`navigator__task_dispatch`、`navigator__task_status`（将 `taskId` 与 `dispatchGroupId` 过滤下推至 SQL），扩展 `navigator__task_update`（支持 `outcomeKind` 与经 `scopedPath` 校验的相对路径 `deliverables`，且工作线程更新严格校验绑定的当前 `runId`，不提前结束原生 run 或释放租约）。
- 新增与既有 `navigator__*` / `im__*` 工具均从通用 `tool_search` 候选中移除。
- 在 `McpHttpServer` 可见性层与工具 handler 双重强制执行 fail-closed 权限矩阵：
  - **本机当前总主管**：允许项目发现、派单、查看自身派单状态；禁止 `navigator__task_update` 与 `navigator__task_handoff`。
  - **读写工作线程**：仅允许自身 `navigator__task_status` / `navigator__task_update`，禁止递归派单（`delegate_task`、`create_threads`、`t3_thread_launch`、`schedule_task`、`navigator__task_dispatch` 等）。
  - **只读工作线程（`read_only_work_thread`）**：仅允许自身 `navigator__task_update` 与 `navigator__task_status`，拒绝所有其他 MCP 与记忆工具。
  - **IM 私聊/群聊/派生保护线程、普通线程、外部 MCP**：严格拒绝本机工作线程派单与状态工具。

## 3. Slice 3：Checkout 写锁调度、Pi 真只读模式与可验证停止

### 按 Checkout 写锁调度器
- 服务端模块：`overlay/files/apps/server/src/im/XtworkCheckoutScheduler.ts`、零依赖门控叶子模块 `overlay/files/apps/server/src/im/XtworkCheckoutLeaseGate.ts`
- 新增租约表 `xtwork_leader_run_leases` 及唯一索引 `ux_leader_slot`（全局 1..3 后台槽位）、`ux_leader_writer`（同一 checkout 仅允许一个在途工作线程写入）、`ix_leader_checkout`。
- 目录身份由服务端结合 `ProjectionStoreV2`（生产环境 `runtimeLayer.layerProduction` 提供）与 `orchestrator.getThreadShell()` + `ProjectService` 计算：真实 Git 仓库及子目录经 `realpath` 解析到所属 Git worktree 顶层目录（不同 worktree 独立并行，同 checkout 不同子目录与符号链接共享写锁）；普通目录使用 `realpath`；无项目工作线程以独立 scratch 文件夹为身份，彼此并行；目录解析失败时不静默退回 `threadId`，而是保持 `waiting`（`unresolved:` 键与 `waiting_reason = 'preparing'`）并随调度/扫描自动重试。
- 调度规则：
  - 全局最多 3 个工作线程并发槽位（`slot` 1..3）；普通用户线程 `task_id IS NULL, slot IS NULL`，不消耗后台槽位且彼此保持原有并行。
  - 同一 checkout 下，工作线程写入与工作线程写入互斥（`waiting_reason = 'checkout_busy'`），并与活跃用户线程双向互斥；同一 checkout 的只读工作线程可与写入并行；同一领航员在不同 checkout 下可并行执行；按 `ticket ASC` 扫描跳过被阻塞目录，不造成队头阻塞。
  - 槽位满时标记 `waiting_reason = 'capacity'`，所属领航员暂停时标记 `waiting_reason = 'navigator_paused'`，并在恢复领航员后立即重调。

### EffectOutbox 领取门槛与启动恢复顺序
- 上游最小接入：`EffectOutbox.ts`（仅依赖零依赖叶子模块 `XtworkCheckoutLeaseGate.ts`，无 ESM 循环依赖）、`runtimeLayer.ts`、`serverRuntimeStartup.ts`、`server.ts`
- `EffectOutbox.claimableCandidatePredicate`（`claimNext` 与 `nextClaimableAt` 共用）在协调器启用后要求 `provider-turn.start` 与 `provider-turn.restart` 必须匹配 `xtwork_leader_run_leases.state = 'held'`；`provider-turn.restart` 复用同一 `(thread_id, run_id)` 已持租约；中断、审批与清理类 effect 不受阻。
- `runtimeLayer.layerProduction` 复用共享 memoized `EffectOutbox.layer` 与 `ProjectionStore.layer` 实例，调度器事务提交后调用 `effectOutbox.notifyAvailable()` 唤醒执行器。
- 启动顺序严格满足：`layerRoutes`（数据库迁移、缓存与协调器恢复钩子就绪）→ `providerRuntimeRecovery.recover` → `orchestrator.recoverDelegatedTasks` → `beforeEffectWorker`（在 `Deferred.await(routesReady)` 后通过延迟 thunk 执行 `XtworkIm.recoverRegisteredCoordinator()`，先恢复活跃用户线程 `held` 租约、清理陈旧租约、补录待启动 outbox 租约、执行 `schedule()`、启用领取门槛并启动事件监听与低频兜底扫描；恢复失败将直接阻断 `startEffectWorker` 启动）→ `startEffectWorker`。

### 真只读模式（内置 Pi）
- 上游最小接入：`ProviderTurnStartService.ts`、`packages/provider-pi/src/server/adapter.ts`、`packages/provider-pi/src/server/mcpExtensionSource.ts`，以及桌面启动器 `runtime/pi/launch.mjs`（环境变量白名单显式保留 `XTWORK_READONLY_WORK_THREAD`）
- 每次启动回合前，`ProviderTurnStartService` 调用 `verifyXtworkWorkThreadTurnStart` 复核领航员状态、`awarenessScope` 与只读 provider 能力：只读模式仅允许内置 Pi（`PI_INSTANCE_ID` + `driver === "pi"`），切换至其他 provider 时在打开 session 前直接拒绝并结算为 `permission_error`。
- 只读工作线程通过服务端可信 `xtworkProtectedPolicy.policyDigest`（`"xtwork:work-thread:read"`）传入 Pi 适配器，启动时自动剔除用户 `--extension`/`--tools` 覆盖，追加 `--no-extensions --tools read,grep,find,ls,mcp__t3-code__navigator__task_status,mcp__t3-code__navigator__task_update` 与受信任桥 `--extension`，并注入 `XTWORK_READONLY_WORK_THREAD=1`（非只读会话强制剥离该环境变量），使 Pi 1.5.2 同时激活 4 个只读内置工具与 2 个结构化任务汇报工具，并在工具注册表与 MCP 过滤层硬阻断 `bash`、`edit`、`write`、`tool_search` 及所有其他工具。
- Pi 扩展在只读模式下仅注册并激活上述 2 个任务汇报桥接工具，且 `tool_call` 钩子优先于 `runtimeMode` 执行硬白名单兜底。

### 可验证超时与停止
- 默认 15 分钟执行超时从 `admitted_at` 开始计时（排队等待时间不计入）。
- 超时或用户停止（支持 `POST /api/xtwork/im/threads/:id/tasks/:taskId/stop` 及旧版任务面板 `cancel`/`DELETE`）先将租约置为 `stopping`（保留槽位与 checkout 写锁）并将任务标记 `waiting_reason = 'stopping'`，下发 `run.interrupt`。
- 状态查询遵循严格 fail-closed：当 `getThreadRecords`/SQL 查询失败、目标 run 缺失或任一关联 provider turn 仍处于非终态（`pending`/`running`）时，绝不提前释放租约；仅在正向确认目标 run 已终态且所有关联 provider turn 均已停止后，才将任务结算为 `blocked + failed`（超时）或 `cancelled + stopped`（用户停止）并释放租约、唤醒下一等待者；若宽限期内未确认停止，则携带明确 `runId` 调用 `ThreadManagementService.forceStopThread({ threadId, runId })` 进行定向强停。

## 4. 关联文档

- 旧版领航员后台任务队列（Phase 2）：[navigator-task-queue.md](./navigator-task-queue.md)
- 领航员记忆与跨对话提及（Phase 1）：[navigator-memory-and-mentions.md](./navigator-memory-and-mentions.md)
- 无项目独立工作区规范：[no-project-workspace.md](./no-project-workspace.md)
