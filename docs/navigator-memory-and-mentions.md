# 领航员核心记忆、跨对话 @ 调用与一键转领航员（Phase 1）

本文档记录 `xtwork_v2` 领航员（Navigator）在 Phase 1 中落地的三项核心能力：结构化主权记忆与静默自动记忆、跨对话 `@领航员` 路由、以及将普通对话一键转为领航员。所有能力均在原有 ADR-013 领航员安全与隔离模型之上扩展，不引入重复实体，也不修改 `packages/contracts/src/rpc.ts`。

## 1. 结构化主权记忆与静默自动记忆

### 存储与迁移
- 服务端模块：`overlay/files/apps/server/src/im/XtworkLeaderMemoryStore.ts`
- 单一真相源为 SQLite 表 `xtwork_leader_memories` 与 `xtwork_leader_memory_migrations`，按 `(leader_id, scope)` 严格分域（桌面端与 Owner 私聊使用 `private`，群聊仅限各自的 `group:<chatId>`）。
- 首次读取某领航员记忆时，会自动将旧版 `leaders/<leaderId>/<scope>/MEMORY.md` 幂等迁移为 `owner: "user"`、`source: "legacy_markdown"` 的结构化条目，同时保留磁盘原文件不动。

### 用户主权与 11,998 字符预算
- 每条记忆带 `owner: "user" | "bot"` 标识：
  - `owner: "user"`（用户锁定）：领航员模型无权修改或遗忘；用户在设置面板中编辑任意 `bot` 条目后，该条目自动升级为 `owner: "user"`。
  - `owner: "bot"`（领航员自动记住）：由模型在日常对话中静默写入，可由模型自行更新或清理，也随时可由用户编辑或删除。
- 单领航员单域最多保存 `200` 条，单条上限 `2,000` 字符。
- 每次注入上下文的 JSON 预算为 `11,998` 字符：优先按创建时间放入全部 `user` 锁定条目，再按最近更新时间放入 `bot` 条目；超出预算的条目标记 `inContext: false`，在前端记忆面板中以低透明度和虚线框标示“超出预算（未注入）”。

### 双轨记忆入口
1. **静默自动记忆（无感记录）**：
   - `ProviderTurnStartService.ts` 通过 `resolveXtworkNavigatorTurnContext(threadId)` 为桌面端领航员对话注入角色设定、预算内结构化记忆 JSON 与静默记忆规则。
   - 在领航员对话里说“请记住我喜欢简短的中文回复”，模型通过 `navigator__memory_save` 保存偏好，成功后才能确认已记住。模型可通过 `navigator__memory_list` 查询已有条目，用 `navigator__memory_update` 或 `navigator__memory_forget` 更正或删除自己的条目。
   - 受保护 IM 群聊回合强制 fail-closed，绝不回退读取或修改 `private` 记忆。
   - 模型通过 `navigator__memory_save` 记下偏好或事实时，对话底部 `LeaderThreadCards` 会展示轻量的“默默记住了”回执，方便随时查看或管理。
2. **显式锁定记忆（`记住：` / `Remember:` 与面板管理）**：
   - 在领航员对话中输入以 `记住：`、`记住:` 或 `Remember:` 开头的消息时，前端拦截并直接写入 `owner: "user"` 锁定记忆（不消耗模型回合），同时弹出回执。
   - 在领航员头部“设置”抽屉内的 `LeaderMemoryPanel` 中，可查看字符预算进度条、直接新增、内联编辑（Enter 保存 / Esc 取消）或删除记忆。

### 工具可见性与会话复用

- `XtworkImMcp.ts` 根据 `NAVIGATOR_MEMORY_TOOLS` 注册四个内置工具。总主管、其他领航员的专属对话、可写工作线程和旧版任务线程可使用所属领航员的记忆。受保护 IM 回合按当前会话范围访问。普通对话、外部 MCP 客户端和只读工作线程均不能列出或调用这些工具。
- 内置工具和插件工具都使用双下划线分隔名称。0.2.2 的插件过滤器把领航员工具当作未启用的插件，导致 `tools/list` 和 `tools/call` 同时被拦截。现在 `XtworkPluginMcp.ts` 按内置注册表排除领航员工具，插件同步也不能覆盖同名工具。列出和调用仍须通过领航员角色检查。
- 内置 Pi 只激活服务端已授权返回的记忆工具。模型可直接调用 `mcp__t3-code__navigator__memory_save` 等工具，无需先搜索。恢复旧对话的工具列表或切换模型后，扩展会重新检查激活状态。写入仍遵循现有审批设置。
- 普通对话转为领航员、切换总主管或解除绑定后，下一回合会按新角色重新建立提供方会话，保留原生对话历史，重新获取有权使用的工具。

## 2. 跨对话 `@领航员` 路由

- 服务端模块：`overlay/files/apps/server/src/im/XtworkLeaderMentions.ts`
- 前端模块：
  - `overlay/files/apps/web/src/components/leader/leaderMentionParser.ts`
  - `overlay/files/apps/web/src/components/leader/useLeaderMentions.ts`
  - `overlay/files/apps/web/src/components/leader/LeaderComposerBanner.tsx`
  - `overlay/files/apps/web/src/components/leader/useLeaderComposerIntercept.ts`
  - `overlay/files/apps/web/src/components/leader/LeaderThreadCards.tsx`

### 路由与边界规则
- 仅消息开头输入 `@` 时在补全菜单中列出领航员（按最长名字优先匹配，支持中英文标点）；句中 `@名字`、文件路径和插件 `@todo-item` 均不受影响。
- 单条消息若同时提及多位领航员或目标领航员处于暂停状态，前端与服务端均拦截发送并保留草稿。
- 有效 `@领航员` 请求会进入该领航员独立的串行队列，只在目标领航员的 `pinnedThreadId` 上发起回合，**不会在当前来源对话中开启新回合**。
- 摘录窗口最多附带来源对话最近 `8` 条消息，单条超过 `600` 字符截断并附加截断提示。
- **范围与安全隔离**：
  - 受保护的远程 IM 对话禁止发起跨对话 `@领航员` 调用（返回 `403`）。
  - 依据目标领航员的 `awarenessScope` 调用 `evaluateThreadAccess` 校验：在范围内才附带最近 8 条摘录；超出范围时仅转发用户显式输入的问题，不读取来源对话历史。
- 回复完成后持久化于 SQLite `xtwork_leader_mentions`，并在来源对话底部以卡片展示状态（排队中 / 处理中 / 已回复 / 未完成）和直达领航员对话的跳转入口。

## 3. 普通对话一键转为领航员

- 入口：侧栏对话右键菜单与对话标题下拉菜单中的“转为领航员”（`turn-into-navigator`）。
- 前端弹窗：`overlay/files/apps/web/src/components/leader/PromoteToNavigatorDialog.tsx`。
- 服务端接口：`POST /api/xtwork/im/leaders/promote-thread`。
- 默认跨对话感知范围为 `all_local`（全部本地对话），弹窗内明确提示该默认范围并允许用户立即切换为“仅指定文件夹”或“仅限当前领航员对话”。
- 服务端严格拒绝运行中对话（`409`）、已归档对话（`404`）、受保护 IM 对话（`409`）、已是领航员专属对话的线程（`409`）以及非桌面端调用（`403`）。
- 转换完成后保留原线程完整历史，通过 `pinnedThreadId` 反向索引自动切换到领航员顶栏、禁用标题自动覆盖，并开启结构化记忆与 `navigator__memory_*` 工具。

## 4. 新增 HTTP 接口汇总

均受桌面端 `desktop-bootstrap` 鉴权保护，位于 `/api/xtwork/im/*`：

| 方法与路径 | 用途 |
| --- | --- |
| `GET /api/xtwork/im/leaders/:id/memories` | 查询结构化记忆与 11,998 字符预算视图 |
| `POST /api/xtwork/im/leaders/:id/memories` | 新增用户锁定记忆（面板或 `记住：` 命令） |
| `PATCH /api/xtwork/im/leaders/:id/memories/:memoryId` | 更新记忆（用户编辑 `bot` 条目自动升级为 `user`） |
| `DELETE /api/xtwork/im/leaders/:id/memories/:memoryId` | 删除记忆（兼容 `POST .../update` 与 `POST .../delete`） |
| `POST /api/xtwork/im/leaders/:id/mention` | 发起跨对话 `@领航员` 请求 |
| `POST /api/xtwork/im/leaders/promote-thread` | 将符合条件的普通对话转为领航员 |
| `GET /api/xtwork/im/threads/:threadId/navigator-cards` | 获取指定对话的记忆回执与跨对话回复卡片 |

## 5. 上游补丁与 Phase 2 边界

- `055-navigator-bot-upgrade.patch` 接入对话和界面，`067-chief-navigator-orchestration.patch` 接入角色权限，`108-navigator-memory-tools.patch` 接入 Pi 工具激活与 MCP 注册层的集成测试。
- Phase 2（待办驱动后台任务队列、跨领航员交接与阻塞唤醒）已落地于独立表 `xtwork_leader_tasks`，详见 [navigator-task-queue.md](./navigator-task-queue.md)。
