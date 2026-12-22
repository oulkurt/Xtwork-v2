# 首次上手引导与无模型发送保护

## 概览

面向小瞳 Work v0.2.0 的正式 Web 首次上手引导、已有用户帮助入口、旧版对话首次续聊范围提示与全路径无模型发送保护。所有状态均优先依据已有服务端事实（`leaders/primary`、`/api/xtwork/model-channels`、`/api/xtwork/legacy-import/thread-policy`），不依赖跨重启易失效的本地 `localStorage` 首次标记，也不修改 `composerDraftStore.ts`。

## 首次上手、旧版回归与已有用户路径

1. **新用户首屏（`ChiefNavigatorOnboardingGate` + `XtworkOnboardingScreen`）**
   - 单一明确主操作「直接开始工作」，默认沿用「小瞳」与默认职责，并提示名称与职责后续随时可改。
   - 点击「修改名称或职责」打开独立个性化弹窗（`XtworkChiefPersonalizeDialog`）：点击取消或按 `Esc` 放弃未保存修改，空名称不可保存并给出 `role="alert"` 提示，保存后才应用。
   - 3 条日常示例（首条为「帮我把这周的工作安排整理成待办清单，先挑出最急的两件」）点击后仅填入真实可编辑草稿，不会自动发送。
2. **旧版回归首屏入口（`XtworkLegacyImportDialog`）**
   - 首屏直接提供「从旧版小瞳 Work 导入」入口，复用正式 `XtworkLegacyImportSection`（不引入 Proma 入口，未点击检测前不后台扫描本机目录）。
   - 未配置模型时仍可完成检测、预览、确认并打开原记录回看。
3. **已有 v2 用户与重看引导（`XtworkHelpMenu` + `XtworkOnboardingHosts`）**
   - 已有总主管用户（服务端 `leaders/primary` 返回 `onboardingRequired: false`）直接进入工作区，不弹出阻塞引导。
   - 侧边栏底部常驻「帮助与引导」（Kubai `CompassIcon`）菜单，可随时打开「重新打开首次上手引导」「查看新版有什么变化」「从旧版小瞳 Work 导入」。
   - 重看引导以浮层承载，不卸载当前对话视图；关闭或按 `Esc` 回到原具体对话与焦点位置，且不影响待处理请求、任务卡片与现有草稿。重看中点选示例若总主管已有草稿，会另开无项目草稿填入，不覆盖原有草稿。

## 模型就绪态与全路径发送保护

1. **共享就绪判定（`xtworkModelReadiness.ts` + `modelChannelsStore.ts`）**
   - 区分未连接模型（`no-channel`）、已登录企业微信但暂无可用公司模型（`signed-in-no-model`）、公司模型同步失败（`company-sync-failed`）、扫码核验中（`company-auth-in-progress`）、未选公司模型（`model-unselected`）、原选模型已移除或停用（`selected-model-unavailable`）与外部渠道未就绪（`provider-unavailable`）。
   - 不把非空 `defaultModelSlug` / `defaultModelSelection` 误判为已就绪；必须核对真实可用模型目录与渠道启用状态。
   - 当某对话原选个人模型被删除或停用，而其他个人或公司渠道仍可用时，前端主动标记为 `selected-model-unavailable` 并阻止发送，防止后端静默回落将当前对话历史误发给其他渠道。
   - 不误拦已就绪的公司渠道、个人渠道、开发回退 `xtwork/standard` 及外部编码代理；允许本地指令（`/feedback`、`/fd`、`/clear`、总主管对话内的 `记住：`）。
2. **全入口发送拦截（`overlay/patches/076-xtwork-onboarding-and-send-guard.patch` + `overlay/patches/079-xtwork-send-guard-hardening.patch`）**
   - 统一覆盖主对话与侧边对话的 `ChatComposer`（含 Enter 快捷键与发送按钮）、`useComposerSend`（含引用回复、`@领航员` 分派、`/side` 侧聊与常规发送）、`useComposerResume`（含挂起队列恢复与续跑）、`chatViewSend`（多模型并发）、`useThreadLifecycle`（独立指令）与 `ChatView.sendAppMessage`。
   - 被拦截时完整保留文字、附件与各对话草稿，同一状态仅在一处报告（打开工牌或状态切换/模型就绪时自动清理旧的发送拦截通知，等待同步时不展示旧错误）；窄视口（320px/390px）下提示条文案独占整行，动作按钮自动换行至次行。
   - **侧聊 `/side` 与新话题边界保护**：旧版导入对话首次成功续聊前、主对话已开启「新话题」（`freshSessionArmed`）或存在排队中的 `freshContext` 任务时，禁止发起新侧聊（含 `/side` 命令、空侧聊与侧栏按钮）；对于预先打开的空侧聊，若主对话已开启或完成新话题导致侧聊分叉点早于主线当前边界，提交前拦截并保留侧聊输入、提示先复制草稿再关闭重开，`ChatComposer` 外部禁发 toast 按对话稳定 ID 去重并在原因变化、解除或离开时立即关闭旧提示；服务端在 `Orchestrator` 中亦跳过早于边界的原生/便携分叉，严禁串发分隔线前后两段历史。
   - **排队与 Pi 底层跨渠道防回落**：显式选择的个人模型失效且存在其他个人渠道时，`provider-pi` 不再静默回落至其他渠道（保留无显式 `default` 初始默认与直接会话的 `xtwork/standard` 合法回退）；已入队的显式模型（含 `xtwork/standard`）从 `models.json` 消失或对应提供方实例被删除时，均在 `Orchestrator` 出队、`queue.resume`、`queued-run.start`、`queued-message.promote-to-steer` 与普通消息发包时保持 `queueHeld: true` 暂停，不批量换绑模型、不被普通发送解开暂停，也不允许原目标失效或与当前运行模型不同的旧排队项通过「立即发送」注入运行中的其他回复，保留原任务与线程选择并提示等待或手动重发。
   - **远端会话渠道隔离**：`useModelChannelsState(false)`、`evaluateModelReadiness` 与多模型 `resolveMultipleModelTargets` 在非主桌面环境下均不读取本机渠道缓存，按远端自身模型目录判定。
3. **旧版记录首次续聊告知（`XtworkLegacyContinuationBar.tsx`）**
   - 在导入对话未被真正非定时新话题（`freshContext: true`）切断之前，依据既有投影事实核对当前选定目标是否已有成功投递记录；首次发送失败或切换至尚未收到旧历史的其他渠道/模型时继续保留简洁范围告知与「改开新话题」入口，新话题切断后不再误提示。
   - 按 `(environmentId, threadId, reconnectEpoch, retryNonce)` 递增请求轮次同步派生策略状态（`useLegacyThreadContinuationPolicy` + `getLegacyBoundaryBlockReason`），从旧记录 A 切到 B 或在 B 返回前切回 A 都会使旧结果立即失效；断线重连后自动重查，失败时提供原地「重试」按钮，且在本地认证 401 时通过 `refreshDesktopPrimaryBearerToken` 重新获取桌面令牌并重试一次。
   - 策略请求失败或账本缺失时采用 fail-closed 禁止带旧历史续聊，并提供「改开新话题」（`/clear` `freshContext`）入口；模型未就绪时明确提示仅本地回看，模型就绪时告知实际历史范围（完整 / 分隔线后部分 / 边界不明仅发新消息）及目标渠道名称。

## 模型选择器中「标准」的当前含义

模型选择器与网关中显示的「标准」对应开发回退模型标识 `xtwork/standard`（定义于 `runtime/gateway.ts`）：仅在显式配置开发回退环境变量（`XTWORK_MODEL_UPSTREAM_URL`、`XTWORK_MODEL_UPSTREAM_MODEL`、`XTWORK_MODEL_UPSTREAM_KEY_FILE` 或 `XTWORK_DEV_FALLBACK=1`）且本机尚无任何已配置/启用渠道时由网关暴露，将请求转发到开发测试上游；一旦存在任意公司或个人渠道会自动隐藏，普通正式安装包中不会出现。本次改动完整保留原有模型选择器语义。

## 涉及代码位置

- 服务端只读策略接口与回归测试：`overlay/files/apps/server/src/xtwork/legacyConversationImporter.ts`、`overlay/files/apps/server/src/xtwork/legacyImportRoutes.ts`、`overlay/files/apps/server/src/xtwork/xtworkQueuedModelGuard.test.ts`
- 前端模型就绪与提示条：`overlay/files/apps/web/src/components/xtwork/modelChannelsStore.ts`、`overlay/files/apps/web/src/components/xtwork/modelChannelsApi.ts`、`overlay/files/apps/web/src/components/chat/xtworkModelReadiness.ts`、`overlay/files/apps/web/src/components/chat/XtworkComposerReadinessBar.tsx`、`overlay/files/apps/web/src/components/chat/XtworkLegacyContinuationBar.tsx`、`overlay/files/apps/web/src/components/chat/XtworkZeroChannelBanner.tsx`、`overlay/files/apps/web/src/components/chat/XtworkCompanyBadge.tsx`、`overlay/files/apps/web/src/components/chat/companyBadge.css`、`overlay/files/apps/web/src/components/settings/XtworkModelChannelsSettings.tsx`、`overlay/files/apps/web/src/components/settings/legacyImportClient.ts`
- 前端引导、个性化、新版变化与帮助入口：`overlay/files/apps/web/src/components/leader/ChiefNavigatorOnboardingGate.tsx`、`overlay/files/apps/web/src/components/onboarding/`、`overlay/files/apps/web/src/components/sidebar/XtworkHelpMenu.tsx`
- 上游最小补丁：`overlay/patches/076-xtwork-onboarding-and-send-guard.patch`、`overlay/patches/079-xtwork-send-guard-hardening.patch`
