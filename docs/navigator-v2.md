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

私有记忆写入内置 `expectedSha256` 乐观校验与双阈值退化检测（`evaluateMemoryDegradation`）：单次写入删减比例超过 `MEMORY_SHRINK_RATIO_THRESHOLD`（`0.3`）或减少标题数达到 `MEMORY_HEADING_DROP_THRESHOLD`（`3`）时拦截直接落盘，转入 `memory_guard` 征询卡片等待桌面 Owner 批准后再提交覆盖；双写主文件与旧镜像前先通过 `xtwork_home_write_journal` 分别落盘双文件旧状态快照，任一步写入失败或进程中断重启均按快照精确回滚并在确认恢复后清理日志。

## 结构化人工征询闸门（Inquiries）

[XtworkNavigatorInquiries.ts](../overlay/files/apps/server/src/im/XtworkNavigatorInquiries.ts) 在 `xtwork_navigator_inquiries` 中管理 6 类结构化人工决策卡片，统一聚合到前端 `Needs You` 中心：

- `ask`：结构化多选或自定义答复问答。
- `offer`：领航员提出的变更/执行提议，经 Owner 确认后落盘状态。
- `peer_create`：对话中触发新建同级领航员预填确认卡；通过 `run_id` 唯一约束保证单回合至多提出 1 张新建领航员请求，防止连环建员。
- `crew_dispatch`：向未列入 `dispatchProjectIds` 的项目发起 Crew 派单前的一键放行卡（可选勾顺便加入白名单）。
- `memory_guard`：记忆大幅删减拦截审批卡，携带删减比例、标题变化与差异预览。
- `squad_handoff`：正交 Squad 跨领航员交接越权升级审批卡，携带源/目标领航员、交接标题、项目与事项标识及结构化升级原因（`capability_tier_upgrade` / `broader_awareness_scope` / `cross_project_awareness_gap` / `cross_project_dispatch_gap` / `project_outside_sender_awareness` / `project_outside_sender_dispatch` / `project_outside_target_awareness` / `project_outside_target_dispatch` / `cross_plugin_tool`；超过 `max_hops = 1` 直接硬拒绝返回 `MAX_HOPS_EXCEEDED`）。

每张卡片记录不可变 `payload_hash` 与当前状态，批复或拒绝请求必须匹配 `expectedPayloadHash` 与版本预期，已裁决卡片禁止二次覆盖。

## 受控 Crew 调度器

[XtworkCrewScheduler.ts](../overlay/files/apps/server/src/im/XtworkCrewScheduler.ts) 在 `xtwork_crew_runs` 表上实现 2 槽无死锁并发调度器（默认 `DEFAULT_CREW_BUDGET`）：

- **并发上限**：全局同时最多 `2` 个运行中 Crew 工单，单项目最多 `1` 个（与 Squad 交接共享 `XtworkSlotArbiter` 2 槽名额）；优先从队列 FIFO 晋升满足项目与全局余量且当前仍具备授权的待办工单。
- **启动租约与崩溃恢复**：每个新建或晋升的工单占用 `30s` 启动租约（`lease_expires_at`），未及时进入运行态或进程重启后在单事务内复核授权并原子撤销或回收槽位；待中断 run 持久化标记 `interrupt_pending`，在读错重试时区分 `queued-run.cancel` 与 `run.interrupt` 直至送达或线程消失。
- **单工单自动编码委派上限与防呆**：借助 `RemoteLaunchDispatchTracker` 与编排层钩子 `052-navigator-v2-slice-2.patch`，在事务与 SQL 活跃状态校验下限制单工单内外部编码 Agent 自动委派最多 `1` 次（`maxAutoDelegationsPerCrew = 1`），第 2 次自动委派被拦截并要求人工干预（幂等重试同 `clientRequestId` 除外）；委派前执行异常或 Fiber 中断会自动回滚已预留次数与幂等记录。
- **终态防抖消化回合**：多个 Crew 在 `4s` 防抖窗口内结束时，合并触发至多 1 次 `auto` 只读消化回合，汇总事项进展而不烧币连环唤醒。
- **归档保护**：当领航员仍有 `running`、`launching` 或 `queued` 状态 Crew 时拒绝归档（HTTP `409`）；允许归档并在提交成功后清理挂起中的 `Inquiries` 与已授权解除的记录。

## 零静默烧币巡检、7 套模板与独立插件授权

### 只读预检巡检（Patrols）

[XtworkNavigatorPatrol.ts](../overlay/files/apps/server/src/im/XtworkNavigatorPatrol.ts) 在 `xtwork_navigator_patrols` 与 `xtwork_navigator_patrol_runs` 中提供 5 类巡检（`items_due`、`threads_attention`、`git_repo_health`、`pr_ci_watch`、`custom_digest`）：

- 所有巡检优先在零 LLM 成本下执行确定性预检，校验领航员自身 `awarenessScope` 交集，禁止越权扫描未授权项目。
- 仓库/事项无异常或状态指纹未变化时直接记为 `silent_clean` 并累计 `tokensAvoided`，不唤醒大模型。
- 检测到真实异常或开启 `wakeLlmOnDelta` 且出现新变化（`items_due` 会忽略由 `patrol` 自身产生的事项以避免自激循环）时记录 `flagged` 或触发受 `auto` 限制的 `woke_llm` 回合。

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

[XtworkImSecurity.ts](../overlay/files/apps/server/src/im/XtworkImSecurity.ts)（`isNavigatorPluginToolAllowed`）与 [XtworkPluginMcp.ts](../overlay/files/apps/server/src/mcp/XtworkPluginMcp.ts) 为每个领航员单独约束可列出、可调用的插件工具：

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
- [LeaderSupervisoryBar.tsx](../overlay/files/apps/web/src/components/leader/LeaderSupervisoryBar.tsx)：顶栏汇聚显示未决 `Needs You` 数量（含 T3 运行时请求、IM 审批、插件审批与结构化征询卡片），「管理」面板提供 4 档能力切换、派单项目白名单与 `pluginToolPolicy`（`inherit` / `none` / `allowlist` 工具勾选框）配置。
- [NavigatorNeedsYouCards.tsx](../overlay/files/apps/web/src/components/leader/NavigatorNeedsYouCards.tsx)：渲染 `ask`、`offer`（含绑定目标、`apply_template` 有效档位与插件授权细节）、`peer_create`、`crew_dispatch`、`memory_guard` 与 `squad_handoff` 六类交互审批卡。
- [NavigatorWorkbenchDrawer.tsx](../overlay/files/apps/web/src/components/leader/NavigatorWorkbenchDrawer.tsx)：四页签工作台抽屉（`Items` 事项追踪与 Snooze、`Crew & Patrols` 2 槽队列与零烧币巡检触发、`Squads` 正交小队创建/拓扑切换/成员止血/事项冻结/交接列表与状态总览、`Home` 查看 `NAVIGATOR.md` 并编辑 `SOUL.md` / `CREW.md` / `MEMORY.md`，并在 `MEMORY.md` SHA 冲突 `409` 时提供一键仅重载最新 `MEMORY` 快照而保留未保存的 `SOUL`/`CREW` 草稿）。

## 正交 Squad 小队路由层（Slice 4）

[XtworkSquadStore.ts](../overlay/files/apps/server/src/im/XtworkSquadStore.ts) 与共享仲裁器 [XtworkSlotArbiter.ts](../overlay/files/apps/server/src/im/XtworkSlotArbiter.ts) 在不修改上游 T3 核心代码（零新增 `.patch`）的前提下，将 Slice 4 正交小队路由层全量实现在 `overlay/files/` 并注入 `XtworkImService.ts`：

- **SQLite 持久化**：`xtwork_squads`、`xtwork_squad_members` 与 `xtwork_squad_handoffs` 随 `statev2.sqlite` 落盘，支持拓扑策略 `hub_only`（默认，仅 Hub 可发起交接）与 `bounded_handoff`（硬上限 `SQUAD_HARD_MAX_HOPS = 1`，第 2 跳直接拒绝返回 `MAX_HOPS_EXCEEDED`）。
- **权限正交、绝不合并**：`evaluateSquadHandoffEscalation` 强制保留源与目标领航员独立边界；凡触发越权或越界条件（`capability_tier_upgrade`、`broader_awareness_scope`、`cross_project_awareness_gap`、`cross_project_dispatch_gap`、`project_outside_sender_awareness`、`project_outside_sender_dispatch`、`project_outside_target_awareness`、`project_outside_target_dispatch`、`cross_plugin_tool`），均拦截自动派发并生成 `squad_handoff` 人工征询卡（无桌面绕过标记）；Owner 拒绝后推进为 `rejected`（附拒绝原因与事件）。
- **成员级独立止血与事项级冻结**：`stop` 通过递增成员独立水位标记 `stoppedThroughSequence` 仅挂起目标成员队列并保留兄弟成员连续性；`freeze-item` 经 `frozenItems` 撤销指定 `itemId` 的排队与启动租约并取消其 `pending_approval`、`queued`、`launching`、`running` 交接，不影响同小队其他事项。
- **全机共享 2 槽与 30s 启动租约**：Crew 与 Squad 共用 [XtworkSlotArbiter.ts](../overlay/files/apps/server/src/im/XtworkSlotArbiter.ts) 同一互斥锁与 SQLite 事务内占位检查（全局 2 槽 / 单项目 1 槽），交接分配 `SQUAD_LAUNCH_LEASE_TTL_MS = 30_000` 启动租约；仅在派发成功后写入 `target_thread_id` 并升迁 `launched`（租约竞争未升迁前返回 `launching`），派发前撤销会清零 `approval_grant` 且不泄露正文；5 秒 `reconcileHandoffs` ticker 过期失效租约并按 `ProjectionStoreThreadNotFoundError` 与终态 `cancelled`/`interrupted` 精准结算并按 FIFO 提升 `queued` 交接。
- **受控自动接力唤醒与提示词注入**：交接获得槽位并唤醒目标领航员前持久化 `triggerOrigin: "auto"` 策略并记录精确 `targetRunId`，通过 [XtworkNavigatorHome.ts](../overlay/files/apps/server/src/im/XtworkNavigatorHome.ts) 注入 `<navigator_squads>` 摘要。
- **领航员归档安全门禁**：领航员存在活跃 Squad 成员身份或任何非终态交接（`pending_approval` / `queued` / `launching` / `running`）时归档返回 HTTP `409`；移出或停止成员并清理非终态交接后方可完成归档。

## 相关文档

- [ADR-014 · 领航员控制面 v2](decisions/014-navigator-control-plane-v2.md)
- [上游与改造层](plan/02-上游与改造层.md)
- [决策索引](../DECISIONS.md)
