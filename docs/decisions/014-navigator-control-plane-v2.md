# ADR-014 · 领航员控制面 v2（能力衰减监管面、事件溯源事项、受控 Crew 与正交 Squad）

- **Date** 2026-11-26（v2.1 修订：2026-11-30）
- **Status** Accepted（v2.1 · 经实证对比与架构裁决批准开工；Slice 1 随 `051-navigator-v2-slice-1.patch`、Slice 2/3 随 `052-navigator-v2-slice-2.patch`、Slice 4 正交 Squad 小队路由层随本分支 `overlay/files/` 实现，实建说明见 [领航员控制面 v2](../navigator-v2.md)；真实账号生产参数复核见 [Q-14](../../DECISIONS.md#pending-decisions)）
- **Evidence** Confirmed（源码基线 `main@2c35238`，综合三方独立审查与 Orca `1.4.283` 一手运行机制对比实证；核实 [Capy Captains](https://docs.capy.ai/captains) 与 [Multica Squads](https://github.com/multica-ai/multica/blob/main/apps/docs/content/docs/squads.mdx) 文档）

## Context

[ADR-013](013-leader-supervisory-threads.md) 已落地领航员（`Navigator`，底层表沿用 `xtwork_leaders`）Slice 1 / Slice 2：桌面侧栏「领航员 / 对话」上下分栏、`open-bot-avatar` 动态头像、多领航员创建与两步归档、IM 渠道原子换绑、按受众分级的 `im_policy_json` 以及按 run 持久化 fail-closed 的 `xtwork_run_policies`；[ADR-012](012-xiaotong-model-channels-and-coding-agents.md) 已完成内置助手「小瞳」Proxy-Only 多渠道模型平面与六大外部编码 Agent 的桌面委派路由；M2/M3（`049`）与小瞳去标识（`050`）均已合入 `main`。

在向“长期交付主管”演进时，产品明确区分三类容易混淆的问题，并锁定演进主轴：

1. **吸收 Entity-Backed Assistant UX（实体化持久交付助手体验）**：以带完成标准 `done_means` 的结构化 `Items`、多选决策卡与预填提议卡、防误删记忆对账、精准 Snooze、按需只读巡检与场景模板，把领航员从“聊天窗口”升级为可追责的长期工作实体。
2. **核心解决 Capability-Based Supervisory Control Plane（基于能力单调衰减的监管控制面）**：把上述自治能力装进 `xtwork_v2` 的多受众 IM 防火墙（飞书、企微、微信私聊与群聊）、单一权威 `userdata/statev2.sqlite` 与 M1c 编码委派体系中，用运行时代码而非提示词堵死混淆代理人（Confused Deputy）与失控烧币风险。
3. **明确拒绝 Multi-Harness Portable Bot Runtime（22 套外部 CLI 可切换主脑运行时）**：保留内置「小瞳」（`xtworkPi`）作为唯一 IM 安全主脑与控制面，避免能力割裂与维护雪崩；外部编码 Agent 统一通过桌面 M1c `delegate_task` 委派。

同时，产品统一中文用户可见术语为 **「领航员」**（英文保持 `Navigator` / `Navigators`），沿用四角色心智模型：领航员（控制面）、工作对话 Crew（数据面）、统一领航员工作目录与事件溯源事项（持久工作态）、小队 Squad（正交路由层）。

## Problem

基于 `main@2c35238` 一手源码核对，必须在守住 [ADR-011](011-mingle-im-bridge.md)、[ADR-012](012-xiaotong-model-channels-and-coding-agents.md) 与 [ADR-013](013-leader-supervisory-threads.md) 全部既有安全不变量的前提下，收口以下 4 处实现漂移与 5 类结构性缺口：

1. **默认 `awarenessScope = all_local` 与桌面 `t3_*` MCP 穿墙（漂移 #1）**：
   - `XtworkLeaderStore.ts` 默认将新建领航员设为 `all_local`，接口遇到未知 `kind` 也回落 `all_local`。
   - 桌面 `xtwork-leader-*` 线程未接入 `awarenessScope` 门禁，`t3_thread_list` / `t3_thread_read` / `t3_thread_search` / `t3_thread_send` / `t3_thread_wait` / `t3_thread_interrupt` / `t3_thread_configure` / `t3_thread_transfer` / `t3_thread_organize` / `t3_thread_update` / `t3_queue` / `t3_pending_request` / `t3_project_*` 可越权读写其他领航员与 `scratch` 下的 IM 线程，且 `t3_thread_read` 会触发 `thread-read-acknowledge` 副作用。
2. **`source: "desktop" | "im"` 无法区分真人与自动唤醒，且策略落库与保护态耦合（漂移 #2）**：
   - 缺乏服务端不可伪造的 `triggerOrigin: "desktop_user" | "im_inbound" | "auto"`，无法在代码层硬制止自动巡检/消化回合越权写文件或执行命令。
   - `persistPolicyBeforeLaunch` 既往无条件写 `xtwork_protected_threads`，导致非受保护桌面策略不能落库，且缺单向保护锁。
   - `XtworkPluginMcp.ts` 仅用 `isImThread(threadId)` 前缀判定，对无前缀受保护线程存在 fail-open 缺口；桌面插件审批 `XtworkPluginApprovals` 未收口进 `Needs You`。
3. **多领航员侧栏 `N+1` 放大与顶栏串行冗余轮询（漂移 #3）**：
   - `GET /api/xtwork/im/leaders` 逐个调用 `fetchLeaderOverview`，导致 `connections.list`、`connections.syncBindings`、`paused.list` 与 `getAgentAwarenessSnapshot()` 按领航员数线性放大；`LeaderSupervisoryBar` 稳态 2.5s 轮询反复串行拉取 `GET /leaders` + `overview`；`projectTitleById` 未传导致范围列表永远退回“本机对话”。
4. **生命周期与模型漂移（漂移 #4）**：
   - `reset-session` 新建置顶线程前未归档旧 `pinnedThreadId`；`XtworkImService.ts` 与 `XtworkImDispatch.ts` 硬编码 `xtwork/standard` 而未跟随小瞳默认模型；`syncBridgeBindings` 在 `connections.list` 失败时仍附带 `triggerReplay: true`。
5. **长期事项、结构化决策与受控自治缺失**：
   - 缺少事件溯源事项（`items` + `item_events` + 事务性发件箱）、结构化征询闸门（`--offer` / `--ask` / 预填建员卡）、防误删记忆对账、无死锁 2 槽 Crew 派单、零静默烧币的按需只读巡检以及正交 Squad 路由。

## Considered Alternatives & 6 Architectural Rulings

以下 6 项核心冲突裁决已正式冻结，后续切片不得回退：

| # | 冲突议题 | 裁决与理由 |
|---|---|---|
| **1** | **权限与只读起步模型** | **保留多受众 IM 防火墙 + `xtwork_run_policies`**，拒绝 `actsAs: "owner"` 与纯提示词 `## Never` 软约束；将起步只读升级为代码级能力单调衰减档位（`observe`、`propose`、`scoped_dispatch`、`full_crew`），所有子工单和 `auto` 自动化仅允许单调降权。 |
| **2** | **主脑执行器与外部编码 Agent** | **拒绝 22 套外部 CLI 可切换主脑**；保留内置「小瞳」（`xtworkPi`）作为唯一 IM 安全主脑与控制面，6 大外部编码 Agent 仅经桌面 M1c `delegate_task` 委派。 |
| **3** | **持久化存储与远程连接** | **拒绝 5 套割裂本地库与专有云锁死**；保留单一权威 `userdata/statev2.sqlite`、独立 `im-bridge` 出站通道与 [ADR-015](015-cross-device-interconnect-and-e2e-relay.md) 零账号自托管中继。 |
| **4** | **多领航员协作拓扑** | **保留正交 Squad 路由层（不合并成员权限）**；从 `hub_only` 起步，后续开放结构化显式点名 + 硬上限 `max_hops = 1` + 成员级 `stoppedThroughSequence` + `frozenItems`，避免父子取消树误杀与乒乓死循环。 |
| **5** | **领航员目录与长期状态** | **取消平行 `drive/` 与自由文本 `NOTES.md`**；统一收口到 `<dataDir>/leaders/<leaderId>/`（宿主托管只读规则文件 `NAVIGATOR.md`、`SOUL.md` 兼容迁移 `ROLE.md`、桌面专用 `CREW.md`、按受众隔离的 `private/MEMORY.md` + `private/memory/` 与 `groups/<groupKey>/MEMORY.md` + `groups/<groupKey>/memory/`、`skills/`），交付事项全量进入 SQLite 事件溯源表。 |
| **6** | **交互入口与审批中心** | **保留 `open-bot-avatar` 与侧栏「领航员 / 对话」上下分栏**；将 T3 运行时请求、`ImApprovals`、`XtworkPluginApprovals`、暂停积压队列以及后续 `--offer`/`--ask` 结构化卡片统一收口到 `Needs You`。 |

同时沿用既有**固定大管家定位**：复用不可归档的 `leader-default`（「小瞳」）作为全局接待分流、桌面授权范围总览与归档渠道兜底接管人，用户本人当 CEO；新安装默认授予 `leader-default` 只读感知 `all_local`（升级保留用户原配置），**项目改代码派单权 `dispatchProjectIds` 始终独立授权**。

## Decision

### 六项超越基线的核心差异化不变量

1. **代码级能力单调衰减（Capability Attenuation）**：服务端按入口盖章 `triggerOrigin`（`desktop_user` / `im_inbound` / `auto`）并在 SQLite 事务内原子绑定 `run_id`；`computePolicyDigest` 公式保持不变以避免升级误重开会话；`xtwork_protected_threads` 强制单向不可降级保护锁；Pi 扩展钩子对 `auto` 回合硬阻断所有非只读工具，对桌面 `xtwork-leader-*` 自动放行只读工具并在任何写/执行前强制确认。
2. **反混淆代理人（Confused Deputy Prevention）**：任何非 Owner 入站、群聊消息、外部事件或跨领航员留言绝不可借用 Owner 桌面权限或跨项目凭据；跨受众聚合统一经 `buildCountsOnlyAwareness` 剥离标题、详情与审批参数。
3. **带乐观并发与事务性发件箱的事件溯源事项（Slice 2）**：在 `statev2.sqlite` 新增 `xtwork_items`（含 `done_means`、6 态状态机、`version`、`others_last_event_id`、`snoozed_until`）、`xtwork_item_links` 与 `xtwork_item_events`（含 `mail IN ('owed','sent')` 与事务分组列 `action`），写入校验 `expectedVersion`，Owner 取消后的事项禁止模型重开。
4. **结构化人工征询闸门（Slice 2）**：新建同级领航员预填确认卡、未授权项目派单确认、多选决策卡（`--ask`）与结构化提议卡（`--offer`）带 Schema 校验并锁定结果，统一经 `Needs You` 确认后执行。
5. **防误删双阈值记忆对账（Slice 2）**：记忆写盘内置并发锁、SHA-256 校验与退化检测（单次写入删减 `> 30%` 文本或减少 `>= 3` 个标题时拦截并转入 `Needs You` 审批）；私聊记忆入群继续强制不可变内容快照哈希审批。
6. **零静默烧币的按需巡检与独立能力 MCP（Slice 3）**：定时/事件巡检默认运行在 `observe` 只读档位，先做轻量确定性预检，无异常静默收尾、仅在确有阻塞或决策时写入 `xtwork_item_events` 并唤醒 `Needs You`；每领航员按能力档位独立授权 MCP 工具，复用既有 `XtworkPluginHost`。

### 需绕开的 7 处工程实证踩坑

1. 非受保护桌面策略绝不可写入 `xtwork_protected_threads`，且受保护线程禁止被任何桌面策略降级覆盖。
2. `XtworkPluginMcp` 必须以 `isProtectedXtworkThread(threadId)` 替代仅前缀判定的 `isImThread(threadId)`，防止无前缀派生受保护线程 fail-open。
3. `syncBridgeBindings` 仅在 `connections.list` 明确成功返回数组时才携带 `triggerReplay: true`，避免桥接异常期间错投。
4. `reset-session` 在创建新置顶线程并更新 `pinnedThreadId` 后必须归档旧活跃置顶线程，防止孤儿线程掉入下方普通对话列表。
5. 领航员建线程与 IM 派发必须通过 `resolveDefaultXiaotongModelSelection(settings)` 动态读取当前生效的小瞳默认模型，不再硬编码 `xtwork/standard`。
6. `GET /api/xtwork/im/leaders` 必须批量单次拉取 `connections.list`、至多 1 次 `connections.syncBindings`、1 次全量 `paused.list({})`、1 次 `getAgentAwarenessSnapshot()` 与 1 次 `ProjectStore.listShells()`；顶栏稳态轮询命中后直连 `leaders/:id/overview`，取消串行 `GET /leaders`。
7. `XtworkImService` 与 `XtworkImMcp` 必须注入真实 `projectTitleById`，避免受权线程列表退化为“本机对话”。

### 四切片实施路线（基于 `main@2c35238`，补丁从 `051` 起编）

#### Slice 1 · 地基加固与漂移收口（薄补丁 `051-navigator-v2-slice-1.patch` · 本期落地）

- **Store 与策略（`XtworkImSecurity.ts`、`XtworkLeaderStore.ts`、`XtworkNavigatorScope.ts`）**：
  - `xtwork_leaders` 新增 `dispatch_project_ids_json TEXT NOT NULL DEFAULT '[]'`；新建领航员默认 `awarenessScope = none`（首次安装 `leader-default` 显式写 `all_local`，老用户升级原样保留）；`parseAwarenessScope` 遇非法数据 fail-closed 回落 `none`；接口严格校验 `awarenessScope` 与 `dispatchProjectIds`（非法返 HTTP `400`）。
  - `xtwork_run_policies` 新增 `trigger_origin TEXT NOT NULL DEFAULT 'auto'`（按 `json_extract(policy_json, '$.source')` 幂等回填，`computePolicyDigest` 保持不变）；仅受保护执行写 `xtwork_protected_threads` 并加单向保护锁；`narrowDelegatedPolicy` 对 `triggerOrigin` 单调衰减。
  - `evaluateThreadAccess` 屏蔽其他领航员桌面线程，放行自身与自身委派子线程（保障 M1c `delegate_task` 零回归）。
- **服务与去 `N+1`（`XtworkImService.ts`、`XtworkImDispatch.ts`、`XtworkLeaderAwareness.ts`、`XtworkImMcp.ts`、`XtworkPluginMcp.ts`）**：
  - 新增 `buildCountsOnlyAwareness`；`buildScopedAwareness` 与 `buildOwnerNeedsYou` 集成桌面 Owner 范围内的 `XtworkPluginApprovals` 与真实 `projectTitleById`。
  - `GET /api/xtwork/im/leaders` 改为批量单次查询 `fetchAllLeaderOverviews`；`reset-session` 自动归档旧置顶线程；动态解析小瞳默认模型；`syncBridgeBindingsOnce` 仅在 `connections.list` 成功时带 `triggerReplay: true`；`XtworkPluginMcp` 切至 `isProtectedXtworkThread`。
- **上游薄补丁 `051-navigator-v2-slice-1.patch`（11 处单点钩子）**：
  - `Orchestrator.ts` / `EventSink.ts` / `mcpSession.ts` / `ProviderSessionManager.ts`：桌面 `xtwork-leader-*` 入站盖章 `triggerOrigin`、事务内绑定 `run_id`、按 `triggerOrigin` 切换重开 Pi 会话并保持桌面会话连续性。
  - `provider-pi`（`adapter.ts`、`mcpExtensionSource.ts`）：注入 `XTWORK_TRIGGER_ORIGIN`、`auto` 回合禁用 `sessionApprovals` 并硬阻断全部非只读工具；桌面 `xtwork-leader-*` 自动放行只读工具并在任何写/执行前强制确认。
  - MCP 门禁（`threadAccess.ts`、`OrchestratorMcpService.ts`、`ThreadMetadataMcpService.ts`、`toolkits/thread/handlers.ts`、`toolkits/project/handlers.ts`）：对 `xtwork-leader-*` 全部线程/搜索/项目读写删改工具套上 `awarenessScope` 校验，并消除 `t3_thread_read` 的 `thread-read-acknowledge` 副作用。
- **前端 UI（`leaderTypes.ts`、`LeaderSidebarSlot.tsx`、`LeaderSupervisoryBar.tsx`）**：
  - 侧栏快速新建增加可选本机项目文件夹勾选（未勾选默认 `none`）；`Needs You` 聚合展示并可一键批复 `pluginApprovals`，且 `awarenessScope = none` 空态提供一键跳转「管理」按钮；顶栏稳态轮询去除冗余 `GET /leaders`。

#### Slice 2 · 事件溯源事项 + 结构化征询闸门 + 统一目录与受控 Crew（规划薄补丁 `052`）

- 在 `statev2.sqlite` 新增 `xtwork_items`、`xtwork_item_links`、`xtwork_item_events`（乐观版本锁 + 事务性发件箱 `mail IN ('owed','sent')` + 精准 Snooze）。
- 统一目录至 `<dataDir>/leaders/<leaderId>/`（宿主托管只读 `NAVIGATOR.md`、`SOUL.md` 兼容迁移 `ROLE.md`、桌面专用 `CREW.md`、按受众隔离 `MEMORY.md` + 防误删双阈值对账与 `skills/`）。
- 落地 `XtworkCrewScheduler.ts`（实时快照推导的 2 槽无死锁并发闸门 + 30s 短启动租约 + 单工单最多 1 次自动编码委派 + 防抖 1 次 `auto` 消化回合）与 `XtworkNavigatorMcp.ts`（桌面一句话建同级领航员预填确认卡、`--offer`/`--ask` 结构化决策卡、受控 `navigator__dispatch_crew`，并在 `xtwork-leader-*` 隐藏裸 `t3_thread_launch` / `create_threads`）。
- 归档领航员时拦截在途运行 Crew 工单、自动取消排队工单并清理挂起审批。

#### Slice 3 · 按需只读巡检、领航员模板与每领航员独立 MCP 工具集

- 基于 `observe` 能力档位与确定性预检的定时/事件巡检（无事静默零烧币，遇异常写事项并入 `Needs You`）。
- 预置场景模板（大总管、CI 失败、PR 评审、依赖更新、文档维护、每日站会笔记、发行说明）与基于 `XtworkPluginHost` 的每领航员独立 MCP 工具授权。

#### Slice 4 · 正交 Squad 小队路由层（Phase 2）

- 新增 `XtworkSquadStore.ts`（`xtwork_squads` / `xtwork_squad_members`），默认 `hub_only`，后续开放 `bounded_handoff`（显式结构化点名 + `max_hops = 1` + `stoppedThroughSequence` + `frozenItems`），与整机共用 2 槽并发限流器；低权成员向高权成员交接跨项目缺口一律进桌面 `Needs You` 单次确认。

### 默认护栏参数

| 参数 | 默认值 | 说明 |
|---|---|---|
| 整机并发 Crew 工单上限 | `2` | 实时快照推导 + 30s 短启动租约，崩溃或 `/stop` 自动释放 |
| 单工单自动编码委派上限 | `1` 次 | 第 2 棒或失败转 `Needs You` |
| Crew 终态防抖消化回合 | `3–5s` 合并至多 `1` 次 | `auto` 档位硬禁写入/派单/建员 |
| 记忆防误删对账阈值 | 删减 `> 30%` 或标题减少 `>= 3` | 命中阈值拦截落盘并转 `Needs You` 确认 |
| 对话建领航员门禁 | 桌面单次预填确认卡 | `run_id UNIQUE` 幂等单回合最多建 1 个 |

## Consequences and Trade-offs

- **收益**：在零破坏既有 IM 受众隔离、按 run fail-closed 策略、单一 SQLite 与薄改上游的前提下，一次性补齐 4 处实现漂移，并为事项闭环、结构化决策、防误删记忆、受控 Crew 派单与按需巡检打牢能力单调衰减地基。
- **代价**：Slice 1 需在 11 处上游单点挂载最小门禁钩子（`051-navigator-v2-slice-1.patch`），且桌面领航员写操作与 `auto` 回合护栏在初期偏保守，待真机运行验证后在 Slice 2/3 经能力档位逐步放开。

## Migration Implications

- **老数据零损平滑升级**：存量 `leader-default`（「小瞳」）保留既有 `awarenessScope`；`xtwork_leaders.dispatch_project_ids_json` 与 `xtwork_run_policies.trigger_origin` 均通过幂等 `ALTER TABLE` + 确定性回填完成迁移；`computePolicyDigest` 未变更，升级后既有活跃会话不误重开。
- **上游与沙箱边界不变**：不修改上游 `pnpm-lock.yaml`，`moejs` 沙箱与 `im-bridge` 零明文凭据不变量完全维持。

## Related Decisions

- [决策索引 · 当前生效](../../DECISIONS.md#当前生效) · [Pending Decisions](../../DECISIONS.md#pending-decisions)
- [ADR-006 · 上游 T3 Code 同步策略](006-upstream-update-policy.md)
- [ADR-011 · 基于 Mingle 渠道层与伴侣范式的内置 IM 远程连接服务](011-mingle-im-bridge.md)
- [ADR-012 · 小瞳模型渠道与编码 Agent 委派](012-xiaotong-model-channels-and-coding-agents.md)
- [ADR-013 · Leader（Captain 式主管实体）、侧栏置顶入口与 Mingle 能力移植边界](013-leader-supervisory-threads.md)
- [ADR-015 · 跨设备互联、渐进式零账号盲转 E2E 中继与可插拔身份控制面](015-cross-device-interconnect-and-e2e-relay.md)
- [02 上游与改造层](../plan/02-上游与改造层.md)
- [10 里程碑与验收](../plan/10-里程碑与验收.md)
- [11 风险与待定](../plan/11-风险与待定.md)
