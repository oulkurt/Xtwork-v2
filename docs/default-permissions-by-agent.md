# 新建对话默认权限按智能体分档

## 概述

小瞳 Work 对新建对话默认权限（`defaultRuntimeMode`）采用「跟随智能体（`null`）」作为默认配置，由 `@t3tools/contracts` 中的单一真源 `resolveDefaultRuntimeModeForAgent` 按实际智能体原生权限能力解析，不新增自定义分类器、待办白名单或改写既有审批机制。

## 权限解析规则

- **内置小瞳（宿主实际注入随包 Pi 运行时的 `xtworkPi`）**：仅当服务端由宿主随包 Pi 注入（`serverSettings.bundledPi !== undefined`）并在 `ProviderRegistry` 实时打标 `isBuiltInAssistant: true`（不写入磁盘状态缓存，陈旧缓存启动时会被剥离）且 `instanceId === "xtworkPi" && driver === "pi"` 时，普通新对话（含无项目、项目与移动端新建任务）及首次创建的无 IM 绑定本地总领航员才默认使用 `full-access`。无随包 Pi 的服务端即使导入同名 `instanceId=xtworkPi`、`driver=pi` 的外部 Pi，或身份缺省/未知，均按保守策略解析为 `approval-required`。
- **其他支持 `auto` 的智能体（如 Codex、Claude、Cursor、OpenCode、Grok、Fx）**：默认使用原生 `auto`（例如 Codex 在 `turn/start` 中对应 `approvalPolicy: "on-request"`、`approvalsReviewer: "auto_review"`、`sandboxPolicy: { type: "workspaceWrite" }`）。
- **其余不支持 `auto` 的外部智能体（如外部 `pi`、Antigravity、Kiro、Muse）**：回落到各自支持的保守兼容模式 `approval-required`。
- **不自动越级与上限约束**：若外部实例不支持目标低权限档或处于组织 `limits.maxRuntimeMode` 上限之下，解析结果绝不会越过目标档或组织上限提升权限。
- **保持不变的边界**：手动选过的权限、已有具体权限的会话或草稿、只读会话、旧版历史导入、分叉对话、远程 IM、团队频道、领航员 `open-thread`/`reset-session`/@提及、被委派工作线程以及无人值守定时任务的既有约束均不提高。
  - **跨对话 `@领航员`**：[useComposerSend.ts](../overlay/patches/090-default-runtime-mode-by-agent.patch) 与 [useLeaderComposerIntercept.ts](../overlay/files/apps/web/src/components/leader/useLeaderComposerIntercept.ts) 沿真实发送链透传当前输入框尚未发送的有效 `originRuntimeMode` 与 `originInteractionMode`；[XtworkImService.ts](../overlay/files/apps/server/src/im/XtworkImService.ts) 与 [XtworkLeaderMentions.ts](../overlay/files/apps/server/src/im/XtworkLeaderMentions.ts) 严格校验请求模式（非法值返回 HTTP 400，旧调用省略字段保持兼容），取可信来源对话壳层、组织 `limits.maxRuntimeMode` 与请求限制三者中最窄的一份（客户端只能收窄、绝不能抬升存量权限），并在发前检查、领航员队列锁及 `Orchestrator.ts` 提交锁内复用 `DispatchModeLimit`（对带更严上限的忙目标启用 `refuseQueuedBehindActive` 直接拒绝排队，不静默取消重试、不永久修改目标权限），提示用户前往目标领航员对话发送并保留原草稿。
  - **绑定本机领航员的无人值守定时任务（含 Webhook）**：`ScheduledTaskService.ts` 对 `xtwork-leader-` 固有前缀及 `xtwork_leaders.pinned_thread_id` 统一做本机领航员线程判定（仅在无 `xtwork_leaders` 表的隔离单测回落 `false`，其余读错误一律 fail-closed）。因 Web 与移动端定时任务表单默认硬编码 `full-access` 且绑定已有对话后无可选权限入口，对绑定本机领航员的隐式来源（`web`、`mobile` 及 `mcp` 代理创建）按 `approval-required` 落盘与校验，在 `upsert`/`setEnabled` 与 `fire`（定时/手动/Webhook）锁内经 `DispatchModeLimit` 拦截向更宽松领航员线程的越界放宽；普通非领航员线程、已有明确授权的任务（含在 Web 修改非绑定字段时保留原明确来源）及组织上限策略均保持不变。

## 关键交互与实现落点

- **协议与解析真源**：[090-default-runtime-mode-by-agent.patch](../overlay/patches/090-default-runtime-mode-by-agent.patch) 在 `packages/contracts/src/server.ts` 增加 `ServerProvider.isBuiltInAssistant` 可选宿主身份标记，在 `packages/contracts/src/providerPolicy.ts` 与 `packages/contracts/src/settings.ts` 提供 `isBuiltInXtworkAssistant`（缺省保守）、`resolveDefaultRuntimeModeForAgent`、`resolveFanoutPreviewRuntimeMode`、`resolveDraftEffectiveRuntimeMode`，并将 `ServerSettings.defaultRuntimeMode` 默认值调整为 `null`（兼容旧配置）。
- **服务端宿主运行时身份**：`ProviderInstanceRegistryHydration` 将 `serverSettings.bundledPi !== undefined && instanceId === "xtworkPi" && driver === "pi"` 注入 `ProviderInstanceRegistry`，`ProviderRegistry` 在快照入库与缓存回放时实时打标/剥离 `isBuiltInAssistant` 且不持久化到状态缓存；`serverRuntimeStartup` 与 `XtworkImService` 同步校验 `serverSettings.bundledPi`。
- **未发送前切换与多模型扇出**：新建草稿默认不固化 `runtimeMode`（为 `null`），发送前切换智能体实时按当前目标解析默认权限；多模型扇出在 `useMultipleModelSend` 中按每个目标分别解析默认权限，混合权限且未手动覆盖时在权限入口以「跟随智能体」展示各目标实际权限，手选任意权限（即便所选档位与最低预览显示值相同，例如混合内置小瞳与 Codex 时手选 `auto`）后立即写入草稿与待确认发送记录并优先覆盖，不支持 `auto` 的目标按保守兼容档 `approval-required` 分发且重载/恢复不会回退到更宽松权限。
- **移动端新建任务**：`apps/mobile/src/features/threads/thread-settings-options.ts` 与 `new-task-flow-provider.tsx` 在「跟随智能体（`null`）」时不再固定 `auto`，统一按实际目标 `ServerProvider`（含宿主内置身份与支持档位）与组织 `managedPolicy.limits.maxRuntimeMode` 解析，保证界面预览与入队提交的 `runtimeMode` 一致。
- **外部 MCP `t3_thread_launch`**：`apps/server/src/mcp/toolkits/project/handlers.ts` 在线程外调用方省略 `runtimeMode` 时不再把调用上限直接当作默认值，也不手写分支，统一调用 `resolveDefaultRuntimeModeForAgent` 按目标提供方与 `effectiveCeiling`（调用者上限与组织上限的较严者）计算默认权限（外部 Pi 与普通新对话一致落到 `approval-required`）；显式手选权限、replay、越权拒绝与线程内继承语义保持不变。
- **首次本地领航员与引导交接**：[XtworkImService.ts](../overlay/files/apps/server/src/im/XtworkImService.ts) 保留 `ensureLeaderDesktopThread` 默认 `approval-required` 给所有共享调用方，仅 `POST /api/xtwork/im/leaders/primary` 在核验无 IM 绑定、读取设置/绑定/提供方均成功、实例启用且具备宿主随包 Pi 身份（内置 `xtworkPi` 尚无已配置模型渠道时同样视为可信内置实例，同时对无随包 Pi 导入的外部 `xtworkPi`、禁用/不可用及查询报错保持保守）并尊重项目显式默认与组织上限后传入解析结果；[ChiefNavigatorOnboardingGate.tsx](../overlay/files/apps/web/src/components/leader/ChiefNavigatorOnboardingGate.tsx) 与 [XtworkOnboardingScreen.tsx](../overlay/files/apps/web/src/components/onboarding/XtworkOnboardingScreen.tsx) 复用引导页已选模型透传给首领航员创建接口，使仅外部 Codex 可选时首条消息按 `auto` 发送。
- **单智能体权限入口与设置页**：当普通模式隐藏模型选择器（`showModelPicker === false`）且未显示底部上下文条时，`ComposerControlsBar` 保留权限芯片菜单供调整权限；`runtimeModeConfig.ts` 统一提供「跟随智能体 / Follow agent」文案图标与多模型扇出权限摘要，设置页 `ProjectDefaultsSettings` 与各权限菜单入口共用同一来源，点击重置返回 `null`。

## 回归测试

- 契约与矩阵单测：[xtworkDefaultRuntimeMode.test.ts](../overlay/files/packages/contracts/src/xtworkDefaultRuntimeMode.test.ts)
- 服务端宿主内置身份与缓存剥离测试：[xtworkBuiltInAssistantIdentity.test.ts](../overlay/files/apps/server/src/provider/xtworkBuiltInAssistantIdentity.test.ts)
- 服务端首次领航员与 fail-closed 测试：[XtworkPrimaryLeaderRuntimeMode.test.ts](../overlay/files/apps/server/src/im/XtworkPrimaryLeaderRuntimeMode.test.ts)
- 跨对话 `@领航员` 锁内边界与领航员定时任务（含 Webhook）测试：[XtworkLeaderDispatchPermissions.test.ts](../overlay/files/apps/server/src/im/XtworkLeaderDispatchPermissions.test.ts)
- 外部 MCP `t3_thread_launch` 缺省与上限测试：[xtworkLaunchRuntimeMode.test.ts](../overlay/files/apps/server/src/mcp/toolkits/project/xtworkLaunchRuntimeMode.test.ts)
- 移动端新建任务「跟随智能体」与预览入队一致测试：[xtworkNewTaskRuntimeMode.test.ts](../overlay/files/apps/mobile/src/features/threads/xtworkNewTaskRuntimeMode.test.ts)
- 单智能体权限入口与多模型扇出浏览器测试：[xtworkDefaultRuntimeMode.browser.test.tsx](../overlay/files/apps/web/src/components/chat/xtworkDefaultRuntimeMode.browser.test.tsx)
- 设置页「跟随智能体」与重置浏览器测试：[xtworkDefaultPermissions.browser.test.tsx](../overlay/files/apps/web/src/components/settings/xtworkDefaultPermissions.browser.test.tsx)
- 仅外部 Codex 首次引导直发首句浏览器测试：[xtworkOnboardingCodexAuto.browser.test.tsx](../overlay/files/apps/web/src/components/onboarding/xtworkOnboardingCodexAuto.browser.test.tsx)
