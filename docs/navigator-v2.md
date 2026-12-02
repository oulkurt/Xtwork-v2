# 领航员控制面 v2（ADR-014 v2.1 Slice 1–4）

本文记录 [ADR-014](decisions/014-navigator-control-plane-v2.md)（v2.1）已合入源码与测试的 Slice 1–4 实建实现（Slice 1–3 含上游补丁 `051-navigator-v2-slice-1.patch` 与 `052-navigator-v2-slice-2.patch`，Slice 4 正交 Squad 小队路由层全量实现在 `overlay/files/`，未新增上游补丁）。

## 能力单调衰减模型

领航员权限由服务端硬控制面按两个正交维度做**单调衰减（monotonic attenuation）**：

1. **领航员能力档位（`CapabilityTier`）**：
   - `observe`：严格只读观察档位；仅允许只读感知与只读 MCP/插件工具，禁止任何写入与标记关注事项（`navigator__item_flag` 禁用）。
   - `propose`（新建默认）：可执行个人工作空间内读写、标记关注事项（`navigator__item_flag`）与结构化征询（`navigator__ask` / `navigator__offer` / `navigator__propose_peer`）。
   - `scoped_dispatch`：可在 `dispatchProjectIds` 白名单项目上直接发起受控 Crew 派单。
   - `full_crew`：全权限档位（未授权新项目与危险写入仍受运行来源与审批闸门约束）。
2. **运行触发来源（`TriggerOrigin`）**：
   - `desktop_user`：桌面真人发起的对话回合，使用领航员配置的能力上限，并在 Pi 扩展钩子中自动放行只读工具与 `navigator__*` 控制面工具，原生写文件与命令执行仍要求单次确认。
   - `im_inbound`：IM 渠道私聊或群聊入站消息触发的回合，受 `xtwork_run_policies` / `xtwork_protected_threads` 单向不可降级保护锁与目录外/群隔离防火墙约束。
   - `auto`：由 `Snooze` 唤醒、Crew 终态防抖消化或只读巡检触发的后台回合；在 Pi 扩展钩子与 `XtworkPluginMcp` / `XtworkNavigatorMcp` 服务端均硬阻断所有非只读工具，仅允许只读感知与至多 3 次 `navigator__item_flag` 上报，且禁止关闭用户主动取消的事项。

`xtwork_leaders` 在 [XtworkLeaderStore.ts](../overlay/files/apps/server/src/im/XtworkLeaderStore.ts) 中保存 `awareness_scope_json`（除首次初始化默认大管家 `leader-default` 显式写入 `all_local` 外，新建领航员默认 `none`）、`dispatch_project_ids_json`、`capability_tier`、`plugin_tool_policy_json` 与 `template_id`。

## 事件溯源事项（Items）与事务发件箱

[XtworkNavigatorItems.ts](../overlay/files/apps/server/src/im/XtworkNavigatorItems.ts) 在 `userdata/statev2.sqlite` 中维护三张表：

- `xtwork_items`：持久化工作事项，强制要求非空完成判据 `done_means`，维护 6 态状态机（`open`、`in_progress`、`waiting_user`、`snoozed`、`done`、`cancelled`）、乐观并发版本号 `version`、`others_last_event_id`、`snoozed_until`、`cancelled_by` 与 `source_origin`。
- `xtwork_item_links`：关联外部线程、Crew 工单、项目或征询卡片。
- `xtwork_item_events`：只追加事件流与事务型发件箱（`mail` 取值 `none`、`owed`、`sent`），并记录 `action` 与 `actor_kind`（`owner`、`leader`、`crew`、`patrol`、`system`）。

核心不变量：

- 写入更新校验 `expectedVersion`，版本冲突返回乐观锁错误（HTTP `409`）。
- 当 `cancelled_by === "owner"` 时写入吸收锁，`leader` / `auto` 后续尝试重开或推进该事项一律拒绝。
- `snooze` 支持定时挂起并在到期扫描时原子唤醒事项、递增 `version` 并写入一条 `mail = 'owed'` 唤醒事件；待发事件经发件箱投递或确认后标记为 `sent`。

## 统一领航员目录（Home）与防误删记忆

[XtworkNavigatorHome.ts](../overlay/files/apps/server/src/im/XtworkNavigatorHome.ts) 将领航员磁盘工作区统一收口至 `<数据目录>/leaders/<leaderId>/`（兼容迁移旧 `companion/leaders/<leaderId>/` 目录中的 `ROLE.md` 等文件）：

- `NAVIGATOR.md`：宿主托管的只读能力与边界清单（含 `capability_tier`、`awarenessScope`、`dispatchProjectIds`、`pluginToolPolicy` 与安全规则），禁止模型或 REST 接口写入（HTTP `403`）。
- `SOUL.md`：领航员人格与职责定义（优先读取 `SOUL.md`，自动回退/同步旧 `ROLE.md`）。
- `CREW.md`：桌面专用派单准则与工程约束，对 `im_inbound` 受保护执行上下文硬隔离不可见。
- `private/MEMORY.md`（及 `private/memory/*.md`）与 `groups/<groupKey>/MEMORY.md`：按受众隔离的长期记忆文件；桌面上下文组装受单文件 `MAX_HOME_PROMPT_BYTES`（`16_384`）预算约束。
- `skills/`：领航员私有技能目录。

私有记忆写入内置 `expectedSha256` 乐观校验与按 Unicode 码点计数的双阈值退化检测（`evaluateMemoryDegradation`）：读取整份 `MEMORY.md`（不按 64 KiB 静默截断，受 4 MiB 安全上限与 `O_NOFOLLOW` 防符号链接穿越保护，且在大小写不敏感文件系统上规范化路径锁键并支持可重入串行化；`im__memory_share` 同样按完整内容生成审批快照与群组副本，并在镜像文件存在且写入失败含 `ENOENT` 时回滚主文件）；`navigator__home_write` 强制要求 `content` 为字符串（缺参或非字符串直接报错），文件名校验通过共享 `isValidMarkdownName` 统一兼容 NFD 组合字符及 Unicode 组合排除字母如 `क़.md`（仅约束实际文件名 UTF-8 字节长度不超过 255 字节以兼容 ext4 与既有组合排除字符笔记、非前导组合符且基础字符数 1..100，并贯穿 `XtworkNavigatorHome`、`reconcilePendingMirrorSyncs` 与 `XtworkImMemory` 避免启动恢复丢弃 NFD 镜像日志或拒读既有笔记），单次写入删减比例超过 `MEMORY_SHRINK_RATIO_THRESHOLD`（`0.3`）或减少标题数达到 `MEMORY_HEADING_DROP_THRESHOLD`（`3`）时拦截直接落盘，转入 `memory_guard` 征询卡片（去重键在启动两阶段事务迁移——先清空待移动/重复键再写入规范键避免唯一索引冲突阻断不同文件审批，且新建查重优先匹配带 `idempotency_key` 的未决保留卡、无匹配时再回退查 `idempotency_key IS NULL` 的未决迁移别名卡防止拒绝保留卡后重复建卡——与新建匹配时均直接基于原始 `payload.relativePath`、`previousSha256` 与 `nextSha256` 重建，不直接二次改写旧折叠键以避免升级后错配卡片；按平台语义精确归一化：macOS 执行 NFC + Unicode 简单 1:1 大小写折叠以等价匹配 `RÉSUMÉ.md`/`résumé.md` 与 `Σ.md`/`ς.md`，Windows 使用完整的 Windows NTFS `$UpCase` UTF-16 映射表精确匹配 NTFS 文件名等价性以保持 `İ.md`/`İ.md`、`Σ.md`/`ς.md` 与 NFC/NFD 独立同时归并 `ᾀ.md`/`ᾈ.md` 与 `RÉSUMÉ.md`/`résumé.md`，Linux 保持字节精确不做 NFC 或大小写折叠）等待桌面 Owner 批准后再在记忆文件锁内完成 409 预检与覆盖；`im__memory_write(scope = "role")`（禁止附带任何非空或纯空白 `note`）、设置页 `POST /leaders/:id/update`（含 `role` 变更）、`/home/write(kind = "soul")` 与 `/companion/role` 统一经由共享 `withLeaderRoleLock` 锁和可崩溃恢复日志 `.xtwork-role-sync.json`（上限 64 MiB，续存未决恢复日志的原始旧基线与 `mode` 防止二次保存失败覆写基线，所有空库首次导入——含超过 64 KiB 的既有 `SOUL.md`——一律经日志写入 `mode: "import"` 并在升级时兼容旧版无 `mode` 导入日志，以便中途崩溃重启先还原原盘文件再重导而非清空）的 `syncLeaderSoulFilesAndDb` 同步 `SOUL.md`、`ROLE.md` 与 `xtwork_leaders.role`（启动经 `reconcileAndBootstrapLeaderRoles` 先调用 `reconcilePendingRoleSync` 对日志各字段与快照布尔/正文一致性做严格校验，再按数据库提交结果收敛磁盘文件；任何 JSON 损坏、结构不一致或非本领航员日志一律保留在盘并抛错，禁止删除绕过回填守卫；若存在未决、损坏或不可读日志则禁止将磁盘角色回填进空数据库；无日志的新库配已有档案时以规范 `SOUL.md` 优先收敛数据库与 `ROLE.md`）；超过 64 KiB 的既有旧笔记在迁移、双写失败回滚及 `restoreMemoryFiles` 恢复路径均使用无 64 KiB 截断的原子写入，且 `.xtwork-sync-*.json` 镜像恢复仅复制已校验哈希的主文件正文并核对目标路径互为镜像对，旧冲突日志恢复不会误删较新写入的镜像标记；双写主文件与旧镜像前先通过可空升级兼容的 `xtwork_home_write_journal` 分别落盘双文件旧状态快照（兼容 `c63b179` 迁移行，将未知镜像状态视作不可删除旧镜像），提交前版本冲突 `409` 先于日志落盘以避免误回滚并发写者，崩溃重启恢复先确认主文件与镜像匹配快照再清理日志。

## 结构化人工征询闸门（Inquiries）

[XtworkNavigatorInquiries.ts](../overlay/files/apps/server/src/im/XtworkNavigatorInquiries.ts) 在 `xtwork_navigator_inquiries` 中管理 6 类结构化人工决策卡片，统一聚合到前端 `Needs You` 中心：

- `ask`：结构化多选或自定义答复问答。
- `offer`：领航员提出的变更/执行提议，经 Owner 确认后落盘状态；其中 `actionType === "update_item"` 强制要求 `expectedVersion` 为严格正整数（非整数或越界返回 HTTP `400`）并精确匹配提案时刻的事项版本，若 Owner 已先修改事项版本则返回 HTTP `409`。
- `peer_create`：对话中触发新建同级领航员预填确认卡；通过 `run_id` 唯一约束保证单回合至多提出 1 张新建领航员请求，防止连环建员。
- `crew_dispatch`：向未列入 `dispatchProjectIds` 的项目发起 Crew 派单前的一键放行卡（可选勾顺便加入白名单）。
- `memory_guard`：记忆大幅删减拦截审批卡，携带删减比例、标题变化与差异预览。
- `squad_handoff`：正交 Squad 跨领航员交接越权升级审批卡，携带源/目标领航员、交接标题、项目与事项标识及结构化升级原因（`capability_tier_upgrade` / `broader_awareness_scope` / `cross_project_awareness_gap` / `cross_project_dispatch_gap` / `project_outside_sender_awareness` / `project_outside_sender_dispatch` / `project_outside_target_awareness` / `project_outside_target_dispatch` / `cross_plugin_tool`；超过 `max_hops = 1` 直接硬拒绝返回 `MAX_HOPS_EXCEEDED`）。

每张卡片记录不可变 `payload_hash` 与当前状态，批复或拒绝请求必须匹配 `expectedPayloadHash` 与版本预期，已裁决卡片禁止二次覆盖。

## 受控 Crew 调度器

[XtworkCrewScheduler.ts](../overlay/files/apps/server/src/im/XtworkCrewScheduler.ts) 在 `xtwork_crew_runs` 表上实现 2 槽无死锁并发调度器（默认 `DEFAULT_CREW_BUDGET`）：

- **并发上限**：全局同时最多 `2` 个运行中 Crew 工单，单项目最多 `1` 个（与 Squad 交接共享 `XtworkSlotArbiter` 2 槽名额；任何 `launching` 行（无论租约是否过期）及 `interrupt_pending = 1` 的待中断工单或交接均持续占槽，直至 `reconcile` 结算或 `getThreadRecords` / 终态事件确认底层 run 已达终态）；优先从队列 FIFO 晋升满足项目与全局余量且当前仍具备授权的待办工单。
- **启动租约、事务提交守卫与崩溃恢复**：每个新建或晋升的工单占用 `30s` 启动租约（`lease_expires_at`），除派发前单一 SQLite 事务复核外，还通过 `registerLaunchCommitGuard` 在 `EventSink` 提交事务内部校验 `xtwork_crew_runs` 租约与 `xtwork_leaders` 授权并原子提交 `state = 'running'` 与精确 `dispatched_run_id`（杜绝并发取消、撤权或并发对账误停正常启动的 Crew）；`reconcileCrewRuns` 全程包裹 `Effect.ensuring` 保障异常或中断必定清理 `inFlightLaunches`，并以并发方式启动同批不同项目工单避免互相阻塞；`requestCrewDispatch` 对并发重复 `clientRequestId` 的唯一约束冲突做幂等收敛；租约过期或快照缺失时通过 `getThreadRecords` 核实真实 run 状态后再晋升、按终态结算或保活，并在 `cancelOrInterruptOrchestratorRun` 中为每次尝试分配唯一 `commandId` 做 `queued-run.cancel` 与 `run.interrupt` 双向回退，仅在终态事件或二次复查确认无活跃 run 时清除 `interrupt_pending`。
- **单工单自动编码委派上限与防呆**：借助 `RemoteLaunchDispatchTracker` 与编排层钩子 `052-navigator-v2-slice-2.patch`，通过 `Effect.uninterruptibleMask` 包裹事务预占与 `onExit` 回滚，严格限制单工单内外部编码 Agent 自动委派最多 `1` 次（`maxAutoDelegationsPerCrew = 1`），异常或 Fiber 中断不会残留未消费计数。
- **请求返回值语义一致**：`requestCrewDispatch` 按工单当前实际状态返回 `pending_approval`、`queued`、`launching`、`failed`、`cancelled` 或 `launched`，派发失败不再误报为 `launched`。
- **终态防抖消化回合**：多个 Crew 在 `4s` 防抖窗口内结束时，合并触发至多 1 次 `auto` 只读消化回合，汇总事项进展而不烧币连环唤醒。
- **归档保护**：当领航员仍有 `running`、`launching`、`queued` 状态或 `interrupt_pending = 1` 的 Crew 时拒绝归档（HTTP `409`）；允许归档并在提交成功后清理挂起中的 `Inquiries` 与已授权解除的记录。

## 零静默烧币巡检、7 套模板与独立插件授权

### 只读预检巡检（Patrols）

[XtworkNavigatorPatrol.ts](../overlay/files/apps/server/src/im/XtworkNavigatorPatrol.ts) 在 `xtwork_navigator_patrols` 与 `xtwork_navigator_patrol_runs` 中提供 5 类巡检（`items_due`、`threads_attention`、`git_repo_health`、`pr_ci_watch`、`custom_digest`）：

- 所有巡检优先在零 LLM 成本下执行确定性预检，校验领航员自身 `awarenessScope` 交集，禁止越权扫描未授权项目；项目列表或对话快照读取失败显式记为 `error` 而非 `silent_clean`；`threads_attention` 通过 `resolveSnapshotThreadAncestors` 与 `classifyNavigatorTargetOwnership` 对缺失普通祖先链按 fail-closed 拦截；`git_repo_health` 显式上报 `git rev-parse`、`git status` 及非无上游分支类的 `git rev-list` 探针错误而非伪报 `silent_clean`。
- 仓库/事项无异常或状态指纹未变化时直接记为 `silent_clean` 并累计 `tokensAvoided`，不唤醒大模型；多仓巡检部分仓库失败时无论是否已有告警均不推进 `last_run_at` 以避免恢复后遗漏提交，已有指纹未变化时跳过重复建项与唤醒，仅记录 `error`。
- 预检完成后、写入事项与唤醒模型前再次复核领航员活跃态、巡检启用态与最新项目感知范围，并在 `message.dispatch` 提交守卫中同时校验全部发现项与项目诊断错误的来源项目，防止预检期间或告警落盘后暂停/撤权仍向模型泄出项目诊断；`items_due` 在单次 SQLite 事务内原子复查活跃态与启用态并唤醒本领航员到期延后事项，`updatePatrol` 在事务内合并局部变更防止并发写丢字段；`appendFlagEvent` 与初始巡检运行记录同事务提交，巡检停用与领航员暂停提前返回路径及唤醒终态写回均在单次 SQLite 事务内原子更新 `xtwork_navigator_patrols` 与 `xtwork_navigator_patrol_runs` 并重读最新 `enabled`/`interval_minutes` 避免覆盖并发停用或调频操作；唤醒前快照失败或非守卫拦截的瞬态 `dispatch` 失败均回退旧指纹与 `last_run_at`，保证下次巡检继续重试唤醒；`custom_digest` 在 SQL 层排除巡检自建事项、按 `(updated_at, id)` 游标分页拉取全部变更事项（突破 200 条单页限制并按事项 `id` 跨页去重避免翻页期间更新重复计数）并分页读取完整事件流避免漏报；`runDuePatrols` 逐条执行前复查巡检启用状态与领航员活跃态，且升级迁移自动由 `xtwork_navigator_patrol_runs` 回填 `last_outcome_at`，`summarizeAllLeaders` 按 `last_outcome_at` 排序并排除从未运行过的 `idle` 巡检。
- 无 `orchestrator` 场景下，既有 `launching`/`running` Crew 在命中匹配线程的终态快照时可直接依据快照结算（`launching` 命中 `completed`/`failed`/`cancelled`/`interrupted` 快照直接结算，`running` 命中匹配的非活跃快照且状态为 `completed`/`failed` 时同样直接结算并跳过运行记录查询）；`launching` 缺失快照且 30s 租约未到期时继续等待，仅当快照指向其他 run 或 30s 租约到期时，若 `projection.getThreadRecords` 可用（`hasRunRecordReader`）则查询运行记录，不可用且 30s 租约到期时直接结算 `failed`；`running` 缺失匹配快照、快照指向其他 run 或非活跃快照状态非 `completed`/`failed` 时，以及待中断工单（`interrupt_pending = 1`）在 `hasRunRecordReader` 为真时经 `projection.getThreadRecords` 核实运行记录（`dispatched_run_id` 非空时严格按该 `runId` 精确匹配；旧记录缺失 `dispatched_run_id` 时，`running` 以及租约到期的 `launching` 可按线程内活跃 run 或末条 run 兜底处理；当无 `orchestrator` 且 `projection.getThreadRecords` 不可用时，`flushPendingInterrupts` 直接返回并保留 `interrupt_pending`）；`dispatched_run_id` 非空时，`flushPendingInterrupts` 仅针对该 `runId` 发送中断命令绝不误停同线程其他活跃 run，并在首次 `getThreadRecords` 读取即返回匹配终态 run、命中终态事件、确认线程不存在、中断后二次查询确认终态，或按该行 `updated_at` 计时满 90s 且在有 `orchestrator` 时同轮两次读取均缺失该 `runId`／仅 `projection` 时单次成功读取缺失该 `runId` 后清除 `interrupt_pending` 释放槽位；`reconcileCrewRuns` 在快照任一非空 `activeRunId` 或 `latestRunId` 指向不同 run 时均忽略无关快照，并在 `hasRunRecordReader` 为真时立即通过 `getThreadRecords` 核实精确 `dispatched_run_id`（无读取器时，到期的 `launching` 直接结算 `failed`，已有 `dispatched_run_id` 的 `running` 不进入 90s 超时兜底）；90s 超时释放槽位（自 `updated_at` 起算）作用于缺少匹配线程快照（含快照 `activeRunId`/`latestRunId` 指向不同 run）的 `running` Crew（当 `getThreadRecords` 找不到 `dispatched_run_id`、run 列表为空、线程已不存在，或 `orchestrator` 与 `projection.getThreadRecords` 均缺失且 `dispatched_run_id IS NULL`、`lease_expires_at IS NULL` 时结算 `failed`），而 `launching` Crew 走匹配快照/精确 run 核实或 30s 启动租约超时；Go 插件宿主仅在新建安装 `installPlugin` 时拒绝保留 ID `"installed"`（不隐藏升级前既有同名或 `cache` 等本地插件），卸载 `DeleteData` 额外防御路径不指向 `h.installedDir`/`h.dataDir`（对遗留 `"installed"` 同样采用两阶段暂存清理 `storage.json`/`schedules.json`），所有安装/重载/卸载变更均通过宿主级 `lifecycleMu` 串行化，其中重载与卸载额外结合每插件 `opMu` 与 `uninstalled` 标志（覆盖功能插件与外观插件）互斥（`setFolder` 也在持 `opMu` 与 `mu` 后复核 `fs.folder` 权限，防止与移除该权限的重载并发竞态）；首次创建 `dataDir`/`installedDir`（覆盖安装暂存、WAL、注册表以及内置/本地插件的存储 `storage`、定时任务 `schedule` 与审计 `audit` 全部目录创建路径）时均经 `ensureDirDurable` 同步新建目录链及其既有父目录（先以 `Lstat` 校验已有路径，对非普通目录/符号链接/Windows `ModeIrregular` 目录联接再经 `Stat` 核验目标为目录，确保有效目录符号链接与 Windows junction 正常放行而悬空链接与普通文件报错且绝不误删；`MkdirAll` 局部失败或目录同步失败时尽力清理已建空目录——忽略单次 `Remove` 错误——并返回错误）；每次安装、重载与卸载在移动当次操作的包或数据目录前均先原子落盘并通过 `syncDir`（Windows 下为空操作，Unix 下检查错误）同步新的 `.lifecycle-tx-<opId>.json` 事务日志（其中 `install` 与 `reload` 在 `stageAndValidatePlugin` 内仅剥离源目录根部的精确小写普通文件 `.xtwork-stage-id`、拒绝其大小写变体或同名目录以防在大小写不敏感卷上误覆插件文件，对每个暂存普通文件执行 `dst.Sync()`，校验通过后以 `O_EXCL` 写入全新 128 位随机标记 `.xtwork-stage-id` 并 `Sync()`——同时 `plugins.Validate` 将该主机内部标记排除在 512 文件/16 MiB 配额统计之外——再自底向上 `syncDirTree` 同步整个暂存目录树，且事务日志记录 `stagingDir`、`stagedFingerprint`（排除 `.xtwork-stage-id` 的纯内容哈希）与非空 `stagedIdentity`：在 Unix 与 Windows `NTFS`/`ReFS` 卷上组合为 `tok:<随机值>@<内核ID>`（Unix 取 `unix:<Dev>:<Ino>:<Perm>`；Windows 先经 `GetVolumeInformationByHandleW` 限定 `NTFS`/`ReFS` 再取 `GetFileInformationByHandleEx(FileIdInfo)` 非全 0/非全 `0xff` 的 `winid128:`，仅 `NTFS` 未取得有效 128 位 ID 时回退 64 位非 `0`/非 `-1` 的 `winid:`），在 FAT/exFAT 等无改名稳定内核索引卷上则记为 `tok:<随机值>`；已提交安装/重载在经 `removeLifecycleTx` 确认删除 WAL 后同时通过 `clearStageIdentity` 仅在标记匹配当次事务时移除目标目录中的 `.xtwork-stage-id`；`sameStagedIdentity` 既校验复合 `tok:@<内核ID>`，又兼容升级前遗留 `unix:`、`winid128:`、`winid:`、`stat:` 与非零 `CreationTime` 的 `win:` 格式 WAL；`reload` 原目标目录已缺失时记 `noBackup=true` 且 `backupDir=""`，`beginDirectorySwapTo` 严格校验 `backupDir==""` 时目标必须不存在、`backupDir!=""` 时目标必须存在；`uninstall` 记录用于回滚的暂存移出路径）；三类操作在写入新 WAL 与移动文件前均经 `findPendingPluginTxs` 扫描既有未决 WAL，遇非 `ENOENT` 的目录或单文件读错即 fail-closed 报错（`install_tx_failed`/`reload_tx_failed`/`uninstall_tx_failed`）绝不绕过不可读 WAL，且 `installPlugin` 还经 `hasUntrackedLegacyBackupForPlugin` 扫描未被 `committedCleanups` 或当次接管 WAL 跟踪的预 WAL 备份（`installedDir` 中的 `.backup-*`，以及 `installedDir`/`dataDir` 中 `.uninstall-*/plugin` 的 `Lstat` 非 `ENOENT` 的备份目录——含空 `plugin` 目录或其他 `Lstat` 错误），遇目录读错报 `install_tx_failed`、发现未恢复预 WAL 备份即报 `install_recovery_pending` 阻断覆写 `deferredRegistryRecords`；移动完当次包/数据目录后再先对受影响目录（`install`/`reload` 同步 `installedDir`；`uninstall` 无论包目录是否已缺失均无条件同步 `installedDir`，在 `deleteData=true` 或移出数据时同步 `dataDir`，并同步全部已创建的嵌套暂存目录 `installRem`/`dataRem`/`legacyRem` 的 `trashPath()`）执行 `syncDir` 持久化，再在 `registry.json` 中原子提交 `committedOps`、`supersededPackageOps`、`committedCleanups` 与 `pendingQuarantines`：经 `saveRegistryWithSync` / `saveRegistryCommitLocked` 区分「替换 `registry.json` 前或 rename 本身失败」（含建临时文件、编码、刷盘、关闭或 rename 失败，均触发内存与磁盘包/数据回滚；其中 `installPlugin` 与 `!hadTarget` 的 `directorySwap.rollback` 均经 `removePluginDirAtomic` 先原子重命名为 `.staging-rm-*` 并 `syncDir` 再删除，杜绝原地半删残留，且所有实时回滚均在受影响目录 `syncDir` 成功后才经 `removeLifecycleTx` 删除 WAL 并同步 `dataDir`）与「rename 已替换 `registry.json` 后 `syncDir` 失败」（保留与新注册表一致的内存状态并返回 `durable=false`：安装/重载/卸载不删 WAL 与清理队列待启动收尾，卸载返 `uninstall_cleanup_failed`，而无 WAL 的 `setEnabled`/`setFolder` 则保持内存对齐新注册表、广播 `server.snapshotChanged`（含 `setEnabled` 在 `fs.folder` 未绑定分支提交已批准的非目录权限后，无论 `durable` 为真返回 `folder_not_selected` 还是 `!durable` 返回 `registry_sync_failed` 均先广播快照）并在 `!durable` 时返回 `registry_sync_failed` 绝不误报成功）；提交时保留旧 `lastCommittedOp` 以及仍待恢复或目录不可读、已有注册记录且未加载插件的 `deferredRegistryRecords`，并接管作废同插件遗留未决 WAL：当新操作授权删数据、旧事务无数据备份或旧事务已提交删数据时归入 `committedOps`/`committedCleanups` 一并清理；仅当旧事务含未提交删除的数据备份且新操作保留数据时记入 `supersededPackageOps` 仅作废包回滚，其中 `deleteData=false` 卸载提交后在目标数据路径空闲时即时还原保留数据，若目标路径被占用则卸载仍成功并将备份与 WAL 留待后续恢复；同宿主 `install`/`reload` 则先沿用旧 `uninstall` WAL 还原未提交删除的保留数据，再写入新 WAL 与移动/暴露当次包——若目标路径被占用则直接报错 `install_data_restore_failed`/`reload_data_restore_failed` 绝不暴露缺数据插件，且 `reload` 一旦还原数据即刻失效 `pluginStorage` 与 `pluginScheduler` 内存缓存以防后续写盘或注册表保存失败回滚覆盖已恢复存储与定时任务；实时提交后，安装与重载仅在 `durable` 为真且 `syncDir(installedDir)` 成功（卸载要求 `durable` 为真且双目录 `syncDir` 成功）后才执行实时清理（其中 `cleanupSupersededTxs` 处理仅作废包回滚、需保留数据的接管旧 WAL 时——覆盖安装、重载及 `deleteData=false` 卸载——还须先确认保留数据已还原且 `dataDir` 与 `installedDir` 双目录 `syncDir` 均成功后才删该旧 WAL）；此后无论当次或接管 WAL 经 `removeLifecycleTx`（删除文件并 `syncDir(dataDir)`）是否成功均继续清理对应旧备份/暂存目录，WAL 删除并同步 `dataDir` 的结果仅决定是否裁剪 `committedOps`/`lastCommittedOp`/`supersededPackageOps` 事务标记，`committedCleanups` 队列则按各备份实际删除结果独立裁剪：若崩溃发生在注册表提交前（含未入注册表的遗留本地插件如 `cache`、无旧目标或目录已交换但未写注册表的重载、多条未提交 WAL 交叉、以及升级前无指纹的未提交安装 WAL），启动恢复 `reconcileLifecycleAndCleanups` 先处理已提交 WAL（若晋升了 `committedCleanups` 须先持久化且同步 `registry.json`，且无论是否晋升，均要求 `dataDir` 与 `installedDir` 双目录 `syncDir` 成功后才经 `removeLifecycleTx` 删除 WAL 并同步 `dataDir`，确认后才裁剪事务标记；孤立事务标记的兜底裁剪同样要求 `!walScanFailed && syncDir(dataDir) == nil`），再按不动点循环（以回滚完成或磁盘变更推进进度，单靠 WAL 删除失败不阻塞链式回滚）分层回滚未提交 WAL（先 `install`/`reload` 经 `removePluginDirAtomic`（先 `rename` 至 `.staging-rm-*` 再 `syncDir`，随后删除）或两步 `rename`（有备份重载先将目标移入 `.staging-uncommitted-*` 再移回备份）清除暂存目标，再 `uninstall` 先数据后包还原原插件与数据，各类回滚均在相关父目录 `syncDir` 成功后才经 `removeLifecycleTx` 删除 WAL 并同步 `dataDir`，且在单次启动周期内重试直至收敛）：所有新写入的 `install`/`reload` WAL 均带非空 `tok:`（Unix 与 Windows `NTFS`/`ReFS` 含 `@<内核ID>`）`stagedIdentity` 与 `stagingDir`：启动恢复对 `install` 与无备份 `reload` 先检查 `stagingDir` 是否仍存在（存在即说明尚未执行向目标目录的 `rename`，直接判完成且绝不触碰目标目录），而有备份 `reload` 在目标已缺失时直接将备份移回目标、仅在备份与目标同时存在时再检查 `stagingDir`（存在则不覆盖外部目标）；若 WAL 仍滞留 `pending`，其 `stagingDir` 记入 `trackedPaths` 免被清扫；当 `stagingDir` 已移走或为空时，带非空 `stagedIdentity` 的 WAL 移除或替换目标目录前均须同时匹配 `stagedFingerprint` 与 `stagedIdentity`（在 Unix 与 Windows `NTFS`/`ReFS` 卷上即使外部完整目录拷贝携带 `.xtwork-stage-id` 也会因内核 ID 不同而保留，且已提交目录在删除 WAL 后已移除该标记）；对历史遗留的空 `stagedIdentity` WAL，无指纹的 `install` 仅在插件未入注册表时移除目标，有指纹的 `install`、有备份的 `reload` 以及 `noBackup=true` 的缺失原目标 `reload` 按 `stagedFingerprint` 校验回滚（而 `noBackup=false` 且 `stagedIdentity == ""` 的缺失备份 `reload` 绝不删除原工作目录）；带非空 `stagedIdentity` 的 `reload` WAL 在缺失备份时仅当目标目录同时满足指纹与身份双重匹配才经 `removePluginDirAtomic` 移除目标，若身份仍匹配但内容指纹已漂移则不判完成、保留目标与 WAL 并经 `skipLocalIDs` 阻止加载（未提交 `install` 与有备份的 `reload` WAL 遇到同身份但指纹漂移时同样经 `skipLocalIDs` 阻止加载），而身份不匹配时则保留目标并在同步父目录后尝试删除过时 WAL；其余遇外部阻塞目录、有备份且身份不匹配的同内容副本或回滚/目录同步失败（若缺失备份已先移至 `.staging-rm-*` 但父目录同步失败，则暂存目录与 WAL 均保留待下次同步后清理）均保留受阻备份与事务日志（目标未被移走时亦保留目标；其中已标记 `supersededPackageOps` 的 `uninstall` WAL 若数据还原受阻——含数据备份 `Lstat` 非 `ENOENT` 的 `EACCES`——仍保留受阻数据备份与 WAL 并经 `skipLocalIDs` 阻止加载，但其包备份会晋升至 `committedCleanups` 并可在同次启动中删除；仅对仍待恢复或目录不可读、已有注册记录且未加载的插件保留 `deferredRegistryRecords`），绝不误删外部目录或唯一副本；若 `dataDir` 目录读取或单条 WAL 文件读取出现非 `ENOENT` 错误，或 `installedDir` 目录读取出现非 `ENOENT` 错误（目录不存在不触发该门控），或启动同步 `dataDir` 失败，则跳过后续全部遗留隔离流程（含旧 `pendingCleanups` 隔离、`pendingQuarantines` 消费与未跟踪预 WAL 备份扫描）并保护全部已注册插件记录，且 `dataDir` 目录或单条 WAL 读取出现非 `ENOENT` 错误时同时经 `skipAllLocal` 跳过加载全部本地插件以防未提交重载在未审 WAL 前生效；双目录未遇非 `ENOENT` 读错且 `syncDir(dataDir)` 成功时，启动先直接将旧 `pendingCleanups` 遗留备份移入 `.quarantine/`，再消费 `pendingQuarantines`，最后扫描未跟踪预 WAL `.backup-*`/`.uninstall-*`（单条未跟踪项直接调用 `quarantineLegacyEntry` 不建队列记录，同批次多条歧义路径先持久化并同步写入 `pendingQuarantines` 再逐条移至 `.quarantine/`；`quarantineLegacyEntry` 要求 `.quarantine/` 与原父目录的 `syncDir` 均成功——含源路径已缺失时的重试——才返回成功，从而已有 `pendingCleanups`/`pendingQuarantines` 待处理记录在任一同步失败时均予保留供下次重试，绝不删除也不在重装后自动复活）；仅当已注册插件缺失目标目录且存在唯一无歧义预 WAL 包备份时才恢复——其中若唯一包备份为 `.backup-*`，先尽力批量隔离该插件全部数据备份（忽略隔离返回值）并继续尝试恢复包；若唯一包备份为 `.uninstall-*`，则无数据备份时直接恢复包，存在多条数据备份时须批量隔离全部成功后才恢复包，存在唯一匹配数据备份且目标数据路径空闲时先合成落盘并目录同步 `uninstall` WAL 再先数据后包还原（待 `dataDir` 与 `installedDir` 双目录 `syncDir` 均成功后经 `removeLifecycleTx` 删除 WAL 并同步 `dataDir`），若唯一数据备份对应的目标数据路径已占用则尽力隔离数据备份（忽略隔离返回值）并继续尝试恢复包；启动清理 `committedCleanups` 队列（涵盖卸载、重载等所有已提交来源）独立要求 `dataDir` 与 `installedDir` 双目录 `syncDir` 均成功后才执行删除，而启动清扫 `.staging-*`（以及 `dataDir` 中 `.lifecycle-tmp-*`/`.registry-*`）也须满足 `!walScanFailed` 且分别在 `syncDir(installedDir)` 与 `syncDir(dataDir)` 成功后才执行（并跳过 `trackedPaths` 中的待恢复暂存目录）；若已提交的卸载在后续目录同步或删残留目录阶段失败则返回 `uninstall_cleanup_failed` 并将路径留存于 `committedCleanups` 供下次启动清理（绝不被重装误还原），而已提交的重载若 `!durable` 或 `syncDir(installedDir)` 失败则同时保留 `committedCleanups` 与 WAL 待启动收尾，同步通过后则尝试经 `removeLifecycleTx` 删除 WAL 并同步 `dataDir`（结果仅决定是否裁剪事务标记），随后无论 WAL 删除是否成功，只要当次重载存在旧目标备份（`swap.hadTarget`；原目录已缺失时不登记包备份清理项，外观插件跳过 `swap.commit()`，功能插件 `swap.commit()` 为空操作）均清理备份并按删除结果独立更新 `committedCleanups`（`swap.commit()` 失败时无论 WAL 是否已删均将备份路径留存于 `committedCleanups` 待启动清理，且重载仍返回成功）；卸载关闭运行中 worker 时同步将 `p.snapshot.State` 置为 `"stopped"` 并在后续报错路径广播快照避免残留 `"running"`；并在释放 `lifecycleMu` 前完成旧 worker 关闭与 `snapshotMu` 单调快照广播；`views.asset`（`getViewAsset`）改用独立读写锁 `p.assetMu.RLock()`，既不阻塞于最长 35s 的 `tools.invoke` worker 执行，又在重载目录交换与卸载期间严格互斥；`scheduleLoop` 通过异步非阻塞 `dispatchDueSchedules(..., wait=false)` 对每个候选插件使用 `p.opMu.TryLock()` 并行派发且受 `bgWG` 托管退出，既杜绝卸载删数据后重建 `schedules.json`，又避免慢回调插件阻塞后续 tick 或其他无关插件的定时任务。

### 7 套双语场景模板（Templates）

[XtworkNavigatorTemplates.ts](../overlay/files/apps/server/src/im/XtworkNavigatorTemplates.ts) 提供 7 套中英文领航员开箱模板：

| 模板 ID | 中文名称 | 默认档位 | 预置巡检数 |
|---|---|---|---|
| `chief_of_staff` | 大总管 | `scoped_dispatch` | 2（`items_due`、`threads_attention`） |
| `ci_triage` | CI 失败排查 | `propose` | 1（`pr_ci_watch`） |
| `pr_reviewer` | PR 评审官 | `propose` | 1（`pr_ci_watch`） |
| `dependency_steward` | 依赖更新管家 | `propose` | 1（`git_repo_health`） |
| `doc_maintainer` | 文档维护者 | `scoped_dispatch` | 1（`git_repo_health`） |
| `daily_standup` | 每日站会笔记 | `observe` | 1（`custom_digest`） |
| `release_notes` | 发行说明官 | `propose` | 1（`custom_digest`） |

### 每领航员插件 MCP 独立授权（`pluginToolPolicy`）

[XtworkImSecurity.ts](../overlay/files/apps/server/src/im/XtworkImSecurity.ts)（`isNavigatorPluginToolAllowed`）、[XtworkNavigatorScope.ts](../overlay/files/apps/server/src/im/XtworkNavigatorScope.ts) 与 [XtworkPluginMcp.ts](../overlay/files/apps/server/src/mcp/XtworkPluginMcp.ts) 为每个领航员单独约束可列出、可调用的插件工具，并在工具/线程控制面（含 `McpToolAccess.writingCaller`/`orchestratingCaller`/`writesThreads`、`OrchestratorMcpService.createThreads/listThreads/readThread/scheduleTask/updateScheduledTask`、`ThreadMetadataMcpService`、`McpToolExposure`、`McpHttpServer`、`ProviderSessionManager`、`Orchestrator`、`packages/provider-pi`、`runtime/pi/launch.mjs`、`t3_thread_launch`、`run_scheduled_task_now`、`issues`、`IssueService`、`LinearIssueTracker` 与 `pullRequests` 工具）统一校验：`observe` 只读档位与 `auto` 回合禁止通用 MCP 写入工具及 `preview_snapshot` 落盘，普通 ID 分叉线程在所有 `dispatchMessage` 路径（含 `thread.metadata.update` 续跑）、`ProviderSessionManager` 活跃会话复用（记录 `navigatorScopedByThread` 并在受限态双向变化时重建会话）/MCP 凭据绑定以及 Pi 适配器与扩展钩子（经 `xtworkNavigatorScoped` / `XTWORK_NAVIGATOR_SCOPED` 透传）均按完整祖先链识别并强制单次确认、禁用 `acceptForSession` 缓存并在审批请求项上显式下发不含 `acceptForSession` 的单次审批选项，缺失策略时默认按只读 fail-closed；受限领航员及其普通 ID 分叉均禁止通过 `t3_thread_launch`、`create_threads`、`tool_search`（生产全局可见性门禁允许 IM 受保护会话调用 `tool_search`，并同步执行 `imToolAllowed` 与插件可见性过滤，不向普通会话暴露 `im__*` 工具）或未绑定线程的定时任务逃逸出权限链；`IssueService.resolveUrl` 对受限调用方先校验项目与团队归属再请求上游 API，`list_thread_issues` 经 `projectScopes` 保留同项目 Linear+GitHub 双绑定并校验 Linear key 团队前缀，`t3_thread_list`/`t3_thread_read`/`t3_thread_update`/`list_thread_pull_requests`/`unlink_pull_request(s)` 按解析后的 `(host, repository)` 过滤并授权仓库关联，`locateAll` 优先匹配已授权本地检出；Owner 私聊计数排除缺失祖先分叉；无论是否需要审批，插件工具每次调用前均实时拉取宿主 `host.list()` 复核工具定义（`readOnly`、`confirm`、`description`、`inputSchema`、`descriptorHash`）并将 `expectedDescriptorHash` 透传至 Go 插件宿主（`plugin-host/host.go`，描述符哈希覆盖 `worker`/`entry` 入口、API 版本、清单与已授权能力、绑定目录、工具元数据与全部源码文件），在持有同一插件执行锁 `opMu` 内复查描述符哈希、清单与 `requireReadOnly` 并直接调用选定 worker，杜绝热重载并发窗口、卸载重装切换入口与审批漂移：

- `mode: "inherit"`：继承宿主已启用插件（受 `observe` 与 `auto` 只读上限单调约束）。
- `mode: "none"`：禁用全部插件工具（仅保留核心 `app__current_time`）。
- `mode: "allowlist"`：基于 `tools: string[]` 做精确名称或通配前缀（如 `todo__*`、`obsidian__read`）放行；`auto` 与 `observe` 下仍强制仅放行只读工具。

## MCP 工具面、HTTP 接口与桌面控制台

### `navigator__*` MCP 控制面工具

[XtworkNavigatorMcp.ts](../overlay/files/apps/server/src/im/XtworkNavigatorMcp.ts) 与 `052-navigator-v2-slice-2.patch` 中的 `McpHttpServer.ts` 仅在**桌面当前活跃置顶领航员线程**（且非 IM 受保护线程）暴露 24 个 `navigator__*` 工具，并在领航员桌面线程隐藏裸 `t3_thread_launch` / `create_threads`：

- **事项与标记**：`navigator__items_list`、`navigator__items_get`、`navigator__item_create`、`navigator__item_update`、`navigator__item_snooze`、`navigator__item_link`、`navigator__item_flag`
- **工作区与记忆**：`navigator__home_read`、`navigator__home_write`
- **征询卡片**：`navigator__inquiries_list`、`navigator__ask`、`navigator__offer`、`navigator__propose_peer`
- **Crew 调度**：`navigator__dispatch_crew`、`navigator__crew_status`、`navigator__crew_cancel`
- **巡检与模板**：`navigator__patrols_list`、`navigator__patrol_trigger`、`navigator__templates_list`
- **正交 Squad 小队**：`navigator__squads_list`、`navigator__squad_get`、`navigator__squad_handoff`、`navigator__squad_stop_member`、`navigator__squad_freeze_item`

在 `packages/provider-pi/src/server/mcpExtensionSource.ts` 中，Pi 扩展钩子与工具命名守卫只放行桥接暴露的 `navigator__item_flag`（在 `auto` 回合）与 `navigator__*`（在桌面领航员交互回合），伪造或越权工具会被拦截。

### 桌面 HTTP 接口（`/api/xtwork/im/*`）

[XtworkImService.ts](../overlay/files/apps/server/src/im/XtworkImService.ts) 仅对本机桌面会话（`desktop-bootstrap`）开放以下新增控制面路由：

- `GET /api/xtwork/im/navigator/catalog`：返回 7 套场景模板与当前启用插件工具目录。
- `GET/POST /api/xtwork/im/leaders/:id/items`、`POST .../items/ack-mail`、`.../items/:itemId/update`、`.../snooze`、`.../link`
- `GET /api/xtwork/im/leaders/:id/inquiries`、`POST .../inquiries/:inquiryId/decide`
- `GET /api/xtwork/im/leaders/:id/crews`、`POST .../crews/dispatch`、`POST .../crews/:crewId/cancel`
- `GET /api/xtwork/im/leaders/:id/home`、`POST .../home/write`
- `GET/POST /api/xtwork/im/leaders/:id/patrols`、`POST .../patrols/:patrolId/{update,delete,run}`
- `GET/POST /api/xtwork/im/squads`、`GET /api/xtwork/im/squads/:squadId`、`POST /api/xtwork/im/squads/:squadId/{update,archive,members,handoffs,freeze-item}`、`POST .../squads/:squadId/members/:leaderId/{stop,resume,remove}`、`POST .../squads/:squadId/handoffs/:handoffId/cancel`

### 桌面 UI（React + Chromium 验证）

- [LeaderSidebarSlot.tsx](../overlay/files/apps/web/src/components/leader/LeaderSidebarSlot.tsx)：侧栏新建表单支持 7 套模板一键套用、模板巡检按需勾选与项目授权多选。
- [LeaderSupervisoryBar.tsx](../overlay/files/apps/web/src/components/leader/LeaderSupervisoryBar.tsx)：顶栏汇聚显示未决 `Needs You` 数量（含 T3 运行时请求、IM 审批、插件审批与结构化征询卡片），「管理」面板提供 4 档能力切换、派单项目白名单与 `pluginToolPolicy`（`inherit` / `none` / `allowlist` 工具勾选框）配置；`runSync` 轮询与 `refreshOverview` 均在发起请求前即分配单调递增 `overviewReqSeqRef`，回写前严格核对请求序号及当前 `threadId`/`matchedLeaderId`，拒绝慢轮询或迟到旧线程概览覆盖最新状态。
- [NavigatorNeedsYouCards.tsx](../overlay/files/apps/web/src/components/leader/NavigatorNeedsYouCards.tsx)：渲染 `ask`、`offer`（含绑定目标、`update_item` 变更与清空字段、`dispatch_crew` 执行 `prompt`、`apply_template` 有效档位与插件授权细节）、`peer_create`、`crew_dispatch`、`memory_guard` 与 `squad_handoff` 六类交互审批卡。
- [NavigatorWorkbenchDrawer.tsx](../overlay/files/apps/web/src/components/leader/NavigatorWorkbenchDrawer.tsx)：四页签工作台抽屉（`Items` 事项追踪与 Snooze、`Crew & Patrols` 2 槽队列与零烧币巡检触发、`Squads` 正交小队创建/拓扑切换/成员止血/事项冻结/交接列表与状态总览、`Home` 查看 `NAVIGATOR.md` 并编辑 `SOUL.md` / `CREW.md` / `MEMORY.md`，通过独立单调序号 `fullLoadSeqRef`、`liveTabsLoadSeqRef`、`homeLoadSeqRef`、`leaderSessionRef` 与 `mountedRef` 隔离 4s 后台轮询与首次全量加载、阻断跨领航员切人（含 A→B 与 A→B→A）及卸载后的迟到回调/表单清空/`onChanged` 触发；切人时立即清空全部上任领航员列表、文本草稿与下拉选项（含 Crew 项目、巡检类型与间隔、Squad 拓扑）并重置 `busy`/`loading`/`error`/`notice`，保存或点击 `Reload Latest` 在途期间继续键入均保留最新草稿与 dirty 标记并同步基准 SHA；在 `MEMORY.md` SHA 冲突 `409` 时即使保存 `SOUL`/`CREW` 仍保留未解决的 `MEMORY` 冲突横幅与重载按钮）。

## 正交 Squad 小队路由层（Slice 4）

[XtworkSquadStore.ts](../overlay/files/apps/server/src/im/XtworkSquadStore.ts) 与共享仲裁器 [XtworkSlotArbiter.ts](../overlay/files/apps/server/src/im/XtworkSlotArbiter.ts) 在不修改上游 T3 核心代码（零新增 `.patch`）的前提下，将 Slice 4 正交小队路由层全量实现在 `overlay/files/` 并注入 `XtworkImService.ts`：

- **SQLite 持久化**：`xtwork_squads`、`xtwork_squad_members` 与 `xtwork_squad_handoffs` 随 `statev2.sqlite` 落盘，支持拓扑策略 `hub_only`（默认，仅 Hub 可发起交接）与 `bounded_handoff`（硬上限 `SQUAD_HARD_MAX_HOPS = 1`，第 2 跳直接拒绝返回 `MAX_HOPS_EXCEEDED`）。
- **权限正交、绝不合并**：`evaluateSquadHandoffEscalation` 强制保留源与目标领航员独立边界；凡触发越权或越界条件（`capability_tier_upgrade`、`broader_awareness_scope`、`cross_project_awareness_gap`、`cross_project_dispatch_gap`、`project_outside_sender_awareness`、`project_outside_sender_dispatch`、`project_outside_target_awareness`、`project_outside_target_dispatch`、`cross_plugin_tool`），均拦截自动派发并生成 `squad_handoff` 人工征询卡（无桌面绕过标记）；Owner 拒绝后推进为 `rejected`（附拒绝原因与事件）。
- **成员级独立止血与事项级冻结**：`stop` 通过递增成员独立水位标记 `stoppedThroughSequence` 仅挂起目标成员队列并保留兄弟成员连续性；`freeze-item` 在事务内重读最新 `frozen_items_json` 避免并发丢项，并撤销指定 `itemId` 的排队与启动租约且取消其 `pending_approval`、`queued`、`launching`、`running` 交接，不影响同小队其他事项。
- **全机共享 2 槽、事务提交守卫与 30s 启动租约**：Crew 与 Squad 共用 [XtworkSlotArbiter.ts](../overlay/files/apps/server/src/im/XtworkSlotArbiter.ts) 同一互斥锁与 SQLite 事务内占位检查（全局 2 槽 / 单项目 1 槽，所有 `launching` 行与 `interrupt_pending = 1` 行在未确认终态前均占槽；`resolveLegacyHandoffProjects` 经 `xtwork_run_policies` 与 `getThreadShell` 还原缺失 `project_id`/`effective_project_id`/`target_thread_id` 或已归档线程的真实项目归属，并同步喂入 `getBudgetView` 与 `getActiveSlotUsage` 预算视图，仍无法解析时统一仅计入全局占用并标记 `hasUnresolvedLegacyProject` fail-closed 暂停放行新排队任务，两者均不将其误计入 `activeByProject["proj-scratch"]`）；排队中未显式指定 `projectId` 的交接在 `reconcileHandoffs` 准入时刻按目标领航员当前置顶线程重算实际目标线程与项目并锁定至派发，且派发前复核与 `EventSink` 提交守卫内均再次核验 `pinned_thread_id` 未漂移（若在途或提交前切换置顶线程则中止派发并安全退回 `queued` 清空 `effective_project_id` 重算，杜绝占 A 槽发 B 线程）；`requestHandoff` 与 `archiveSquad`（调用 `reconcileHandoffs(now, { settleOnly: true })` 仅结算已完成交接而不触发新排队任务）均在单次 SQLite 事务内复核小队活跃态、成员状态、事项冻结与权限升级；`reconcileHandoffs` 经 `xtwork_run_policies` 恢复缺失 `target_thread_id` 与 `target_run_id` 的历史 `running` 交接，并统一通过 `orchestrator` 或 `projection.getThreadRecords` 精确读取目标线程的 run 记录（按 `target_run_id` 或 `userMessageId` `squad-msg:<handoffId>:` 匹配归属 run，即使同置顶线程已有更新的 `latestRunId` 仍可按精确 run 状态及时结算释放槽位；仅当两者均缺失的纯快照回退路径才要求已识别 `runningRunId` 且 `snapThread.latestRunId === runningRunId`，绝不采纳无归属 run 或其他 run 的快照终态），在预约锁内登记 `inFlightHandoffLaunches` 并通过 `Effect.ensuring` 清理、并发派发同批不同项目交接且隔离单条派发失败不中断兄弟项目；发起新派发时，交接与 Crew 若缺失 `orchestrator` 均直接标记 `failed` 释放槽位（既有运行中、启动中及 `interrupt_pending = 1` 的 Squad 交接与 Crew 工单仍均通过 `projection.getThreadRecords` 核实精确 run 终态完成对账结算并清理 `interrupt_pending`，绝不永久占槽或阻断小队归档），并通过 `registerLaunchCommitGuard` 在 `EventSink` 提交事务内复核租约与成员/范围有效性并原子提交 `state = 'running'`、`target_thread_id` 与 `target_run_id`；租约过期恢复、`cancelHandoff`、`stopMember` 与 `setItemFrozen` 均统一兜底查询 `xtwork_run_policies`（含仅记录 `thread_id` 而 `run_id IS NULL` 的策略行），将待中断线程写入内部 `interrupt_thread_id` 并置 `interrupt_pending = 1`（`flushPendingInterrupts` 在缺失线程 ID 且无法从策略恢复时保持 `interrupt_pending = 1` fail-closed，绝不静默清零放行归档），未派发出 `target_run_id` 的过期或新取消交接一律撤销 `approval_grant = 'none'` 并清空公开 `target_thread_id`，且历史缺失 `targetRunId` 的失败行均由 `filterVisibleSquadHandoffs`（要求 `targetThreadId !== null && targetRunId !== null && approvalGrant !== "none"`）严格隐藏正文；`cancelHandoff` 经 `flushPendingInterrupts` 与 5 秒 `reconcileHandoffs` ticker 执行 `queued-run.cancel <-> run.interrupt` 双向重试，仅在终态事件或二次查询确认 run 终止后清除 `interrupt_pending`。
- **受控自动接力唤醒与提示词注入**：交接获得槽位并唤醒目标领航员前持久化 `triggerOrigin: "auto"` 策略并记录精确 `targetRunId`，通过 [XtworkNavigatorHome.ts](../overlay/files/apps/server/src/im/XtworkNavigatorHome.ts) 注入 `<navigator_squads>` 摘要；启动时 `effective_project_id` 回填仅对未派发排队行使用当前置顶线程项目，对已派发/运行中/待中断但缺项目、线程与策略的遗留行保持 `effective_project_id = NULL`（fail-closed）而绝不归入目标领航员新置顶项目，遇到单行 `getLeader` 或 `getThreadShell` 临时查询异常一律跳过该行而不写入 `proj-scratch` 也不阻塞服务启动，待后续 `reconcileHandoffs` 自动重试。
- **领航员归档安全门禁**：领航员存在活跃 Squad 成员身份或任何非终态/待中断交接（`pending_approval` / `queued` / `launching` / `running` / `interrupt_pending = 1`）时归档返回 HTTP `409`；移出或停止成员并确认所有交接与中断终态后方可完成归档。

## 相关文档

- [ADR-014 · 领航员控制面 v2](decisions/014-navigator-control-plane-v2.md)
- [上游与改造层](plan/02-上游与改造层.md)
- [决策索引](../DECISIONS.md)
