# 首次上手引导与无模型发送保护

## 概览

面向小瞳 Work v0.2.0 的正式 Web 首次上手引导、已有用户帮助入口、旧版对话首次续聊范围提示与全路径无模型发送保护。所有状态均优先依据已有服务端事实（`leaders/primary`、`/api/xtwork/channels/state`、`/api/xtwork/legacy-import/thread-policy`），不依赖跨重启易失效的本地 `localStorage` 首次标记，也不修改 `composerDraftStore.ts`。

## 首次上手、旧版回归与已有用户路径

1. **新用户首屏（`ChiefNavigatorOnboardingGate` + `XtworkOnboardingScreen` + `XtworkBluePlush` + `XtworkOnboardingConnectDialog`）**
   - 采用单一中心构图与容器上沿定位，上方是圆润大对话气泡，下方是蓝发毛绒小瞳角色（`./XtworkBluePlush` 具名导出 `<XtworkBluePlush quiet={boolean} gazePaused={boolean} gazeLayoutKey={string} />`，在精细指针设备上支持随鼠标轻微转动眼神并在静止后停稳；首屏并排或上置展示连接面板且小瞳仍可见时继续跟随指针，在离开窗口、失焦、触屏、减少动态效果、短窄屏隐藏角色或阻塞弹窗/菜单/提交/口令验证期间自动回中并暂停）。左上保留 `<XtworkBrandWordmark size="sidebar" classicOverride />`，右上提供「先进入工作区」（重看态为「返回原对话」），底部提供「导入旧版对话」与「自定义小瞳」入口。
   - 气泡内置真实多行输入与附件处理，复用 `composerDraftStore`、`composerAttachmentFiles` 与 `imageCompression`。第 0 帧即可聚焦输入、粘贴或拖放附件，输入法组词回车不触发提交。开始编辑、添加附件、打开其他动作或展示状态反馈时，气泡尾部在约 160ms 内收起，角色进入安静态后不再反复动画。
   - 开场主容器、连接来源弹窗与模型选择菜单共用 `onKeyDownCapture` 拦截 `repeat` 态 `Enter` 对按钮/菜单项的默认激活（保留 IME 组词、方向键与松键后单次确认），防止无模型长按回车连续点开公司验证或在 503 失败后焦点切至重试按钮时自动重复提交。
   - 开场附件收口严格保护用户输入：非图片文件先复用现有 `addFiles` 完成缺失附件标记重选替换，其余用户明确添加的普通文件直接以 `allowDuplicates: true` 加入（每份独立可见可删，发送前零预读文件内容，同名不同内容不互相覆盖）；未经重压缩的图片复用现有去重指纹与 `createComposerImageThumbnail` 核验可预览（避免对已入稿或同批重复图片二次解码），损坏图片拦截并提示「无法读取图片…」，保留其余正文与有效附件，不渲染破图也不误发。
   - 窄矮窗口适配在 `max-height: 460px` 以下启用紧缩间距（`padding-block-start: clamp(4px, calc((100svh - 336px) / 3), 33px)`），与 461px 以上常规规则平滑衔接，确保 500–541px 连续缩放不跳动。
   - 模型状态区分 `checking`、`error`（带原地重试）、`waiting`、`ready`、`sync-failed`、`signed-in-no-model`、`selected-model-unavailable`、`model-unselected` 与 `disconnected`。未就绪时左下仅保留添加附件，右下仅保留唯一连接动作「连接模型」（有草稿内容时提高对比度）。点击「连接模型」、有草稿按发送、或从模型选择器点「连接或管理模型…」均留在同一蓝发毛绒欢迎页内打开轻量连接弹窗（`XtworkOnboardingConnectDialog`），绝不提前创建总主管、不路由切到主工作区或 `/settings/channels`、不自动扫码、不自动扫盘、不自动发送。未取得公司渠道入口资格的普通用户直接看到简洁的个人连接方式选择（API 密钥 / 账号订阅，已有渠道时附轻量模型选用与编辑入口），不展示公司模型选项、企业微信扫码、团队或工牌字样；取得资格后先呈现「公司模型 / 个人渠道」来源选择，点「个人渠道」在同一弹窗内就地切换配置与选用，点「公司模型」才展示独立态 `XtworkCompanyBadge`。个人渠道表单与 OAuth 订阅登录复用 `XtworkChannelFormFields` / `XtworkOAuthLoginPanel`（与设置页 `XtworkModelChannelsSettings` 共用同一套 API 与安全校验，选定方式后才展示必需字段，接口地址/自定义模型/Mix 收在「更多选项」中，拉取模型或保存时会先清空旧测试结果避免重复展示相同错误），可用模型清单与状态均单一来源于 `modelChannelsStore` 与 `resolveOnboardingModelOptions`。首次全屏欢迎页打开连接弹层时采用透明无模糊遮罩并纯 CSS 切换视觉编排：≥960px 保留原暖底/暗色背景并去掉背景模糊，气泡与上下辅助栏柔和退去，原蓝发毛绒小瞳清晰靠左（330px + 42px 间隔 + 512px 面板整体居中，短高视口内部滚动），<960px 单列优先（足够高时顶部保留小瞳，矮屏收起以保滚动与键盘），动效随 `prefers-reduced-motion: reduce` 关闭；仅作用于欢迎连接弹层，不影响普通设置与嵌套下拉。完成保存、选用或公司模型同步后关闭弹窗并将焦点还回欢迎输入框，原草稿、附件与个性化设定完整保留且不自动发送；取消或按 `Esc` / `×` 时，若原输入框已有文字则无论按钮或回车入口均还焦原输入框（保留光标位置且不抢夺用户主动切出的焦点），空白键盘路径还焦原触发按钮，表单有未保存改动时先给就地丢弃确认，重新打开不跳出。
   - 模型就绪时在工具行标明实际来源与模型，右侧显示明确发送按钮。旧默认模型失效、已选模型被停用、桌面渠道状态未读到或存在多个可用模型且无默认时，均不跨来源自动回落，明确提示用户重新选择并保留草稿。`xtwork/standard` 仅在真实开发回退（`zeroChannelState === false` 且无已配置渠道和企业微信登录）时显示。
   - 从首屏发起真实发送时，先完成总主管初始化，再通过 `composerDraftStore.moveComposerContent(from, to)` 原子迁移正文、图片与文件附件并单独应用已选模型，确认目标草稿完整转移且未发生 409 并发抢占或目标被占用时，才经由 `useOnboardingHandoffSendEffect`（通过 `overlay/patches/081-xtwork-onboarding-handoff-send.patch` 接入 `ChatComposer`）在完成目录、渠道、工牌与附件上传校验后精确核对内容与模型并触发一次正式发送。环境、身份、路由变化或状态不一致时自动撤销待发标记并完整保留双方草稿。
   - 已彻底移除首屏旧 `finalizeOnboarding({ kind: "channels" })` 路径及 `086-company-access-gate.patch` 中仅为该跳转服务的 `setAppModalReturnTarget` / `consumeAppModalReturnFocusComposer` 还焦与 `useShownThreadRouteTarget` 路由覆盖逻辑；仅有明确发送、跳过进入工作区或打开旧版导入对话等既有主动动作才会完成总主管初始化。
   - **公司渠道入口资格门槛与隐藏口令路径（`xtworkCompanyInvitation.ts` + `companyAccess.ts` + `086-company-access-gate.patch`）**：
     - 资格状态由服务端持久化于 `<dataDir>/channels/company-access.json`（严格校验 `version === 1`、布尔 `eligible` 与安全非负整数 `revision`，损坏或未知记录一律 fail-closed 保持关闭），并与 `ChannelManager`、网关编译及 `/api/xtwork/channels/*` 路由共享同一份判断。
     - 既有工牌口令仅在本地与服务端做精确比对，无独立远端邀请码校验接口；口令只用于解锁公司入口可见性与允许发起企业认证，绝不能绕过企业微信 OIDC 认证、成员校验、模型目录或发送权限。
     - 历史已授权用户（无 `company-access.json` 但本机系统钥匙串中已存有有效公司登录凭据）启动时自动平滑迁移为已解锁；仅残留旧 `channels.json` 记录、旧模型选择或钥匙串读取报错回落均不会解锁。退出公司登录或认证失效（401/403）会清除本机凭据与网关路由，并在 `company-access.json` 持久撤销写入成功后才翻转内存资格与返回成功；若资格文件写入失败则保留可重试退出入口、刷新权威状态并阻断越权使用，重启后仍可通过未登录态的安静文字动作「交还工牌」完成重试（复用 `POST /api/xtwork/channels/company/logout` 并携带 `onlyWhenSignedOut: true`，服务端在互斥内校验未登录且无在途登录，并发进入等待或已登录态时返回 409 防止误登出）。`POST /api/xtwork/channels/company/sync` 显式区分 `ok` 与原始 `syncError`，401/403 自动退出后 UI 展示同步失败错误而不误报成功。
     - 引导页与主桌面普通聊天输入框均支持隐藏输入或粘贴独立口令：粘贴时保留原有草稿、选区与附件，手打提交时（忽略 IME 组字）立即清空口令文本并保留附件，均不发送给模型、不写入消息记录、不进入 `composerDraftStore` 持久化（含超 32 MiB 附件容量回退路径）与草稿转移；触发后通过 `useCompanyInvitationClaim` 与 `XtworkInvitationClaimOverlay`（主桌面经 `093-company-invitation-feedback.patch` 接入 `ChatComposer`）就地展示脱敏遮罩验证反馈（绝不回显明文口令），对在途重复粘贴去重，支持按 `Esc` 或取消按钮中止旧请求并防止过期响应劫持界面，失败时就地提供重试与关闭，验证成功后无缝展开工牌界面；准入口令维持严格精确比对，防外发/暂存/队列/持久化/引导入口统一通过 `companyInvitationSanitizer.ts` 对首尾空白规范化后的独立口令拦截，并复用 `@t3tools/shared/composerContextReferences` 的 `collectComposerContextReferences` 解析器，覆盖引用任务卡继续工作（早于 `interceptWorkCardReplyQuoteSend`）、审批拒绝反馈、多题待答全部自定义答案（公共提交入口逐题检查并仅清理命中题，保留其余正文与附件）、待答选选项及停止/超时回拼草稿（正反向均按字段清理后再拼接并保留附件与撤回）、预览标注/评审引用插入前、直发、`promptStashStore` / `⌘S` 暂存（误按 `⌘S` 仅提示「口令不能暂存，已保留在输入框中。」不清空内存草稿与附件且不入暂存）与排队消息编辑（不破坏原排队消息或附件，普通正文含局部词正常放行）；主桌面 `ChatComposer` 的工牌状态订阅独立于当前所选智能体提供方（选中 Codex/Claude 时验证成功后不再因订阅切换而立刻关闭工牌），`CompanyAccessStore` 复用 `runtime/channelManager.ts` 现有 `readFile` 与 `atomicWriteJson0600` 持久化，通过 `POST /api/xtwork/channels/company/claim` 校验后复用既有工牌验证交互。
2. **旧版回归首屏入口（`XtworkLegacyImportDialog`）**
   - 首屏底部提供「导入旧版对话」入口，弹窗标题采用「好久不见。要把以前的对话一起带过来吗？」，直接复用正式 `XtworkLegacyImportSection` 的说明与流程（无 Proma，未点检测不后台扫盘，确认预览后才写入「无项目工作区」，未配模型也能直接回看）。
   - 跨弹窗动作（打开已导入对话、已归档列表或发送首条消息）初始化总主管时若 `POST /api/xtwork/im/leaders/primary` 失败（如 503），欢迎页会保留原目标、草稿与个性化输入并提供就地重试按钮（复用同一幂等 `clientRequestId`，不重复写入旧版导入，409 命中既有总主管时不覆写已有草稿与附件且不自动发送）、展示慢请求状态并同步防双击，窄屏自动将错误与重试按钮滚入视口。已导入场景提示「旧版对话已导入，暂时打不开。无需重新导入。」，不误报草稿。
3. **已有 v2 用户、帮助重看与「新版有什么变化」（`XtworkHelpMenu` + `XtworkOnboardingHosts` + `XtworkWhatsNewDrawer`）**
   - 已有总主管用户（服务端 `leaders/primary` 返回 `onboardingRequired: false`）直接进入工作区，不弹出阻塞引导。
   - 侧边栏底部常驻「帮助与引导」（Kubai `CompassIcon`）菜单，可随时打开「重新打开首次上手引导」「查看新版有什么变化」「从旧版小瞳 Work 导入」。
   - 重看引导直接复用同一套气泡与毛绒小瞳首屏组件，按环境与总主管身份隔离独立草稿 ID，关闭或按 `Esc` 回到原具体对话与焦点位置，不影响待处理请求、任务卡片与现有草稿。若在重看页主动发送且总主管对话已有草稿，会将重看草稿安全移至新无项目草稿并明确提示手动确认，不覆盖原草稿也不自动发送。首屏与重看路径初始化临时工作区失败时通过 `openScratchProject(env, null)`（`overlay/patches/082-scratch-silent-failure.patch`，仅放开 `failureTitle` 允许传 `null` 抑制通用错误 toast，其余调用不变）抑制通用错误 toast，由开场统一经 `notifyOnboardingStagedDraft` 给出带 `actionLayout: "stacked-end"` 布局与「打开暂存草稿」找回按钮的具体提示（普通工作区入口保持原通用错误提示）；点击找回按钮经 `onboardingReturnFocusElement` 把可见的工作区输入框（含窄屏收起态输入按钮）或帮助按钮登记为还焦目标，隐藏元素跳过，`Esc` 关闭后焦点不再落在 BODY。首次 Gate 交付新工作区时的暂存找回、移至无项目草稿、409 保留与导航失败提示统一经 `deferGateNotificationAfterReveal` 推迟到 reveal 后的下一绘制帧显示，避免与 ResizeObserver 同帧挂载测量控件产生循环告警；意图投递、草稿转移、导航与完成回调不等动画帧。
   - 「新版有什么变化」（`XtworkWhatsNewDrawer`）列出总主管、待办、日程、本地笔记与旧版导入的真实工作区快捷入口，不携带演示场景或示例带入。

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
   - **远端会话渠道隔离**：`useModelChannelsState(false)`、`evaluateModelReadiness` 与多模型 `resolveMultipleModelTargets` 在非主桌面环境下均不读取本机渠道缓存，仅依据目标远端环境自身权威模型目录（含远端已授权的非自定义公司模型）判定，不能借本机资格解锁其他环境，未授权仍不可见。
3. **旧版记录首次续聊告知（`XtworkLegacyContinuationBar.tsx`）**
   - 在导入对话未被真正非定时新话题（`freshContext: true`）切断之前，依据既有投影事实核对当前选定目标是否已有成功投递记录；首次发送失败或切换至尚未收到旧历史的其他渠道/模型时继续保留简洁范围告知与「改开新话题」入口，新话题切断后不再误提示。
   - 按 `(environmentId, threadId, reconnectEpoch, retryNonce)` 递增请求轮次同步派生策略状态（`useLegacyThreadContinuationPolicy` + `getLegacyBoundaryBlockReason`），从旧记录 A 切到 B 或在 B 返回前切回 A 都会使旧结果立即失效；断线重连后自动重查，失败时提供原地「重试」按钮，且在本地认证 401 时通过 `refreshDesktopPrimaryBearerToken` 重新获取桌面令牌并重试一次。
   - 策略请求失败或账本缺失时采用 fail-closed 禁止带旧历史续聊，并提供「改开新话题」（`/clear` `freshContext`）入口；当 `ChatComposer` 展示旧版专属提示条时收起重复的通用 `fresh-session` 提示，无模型开启新话题时中间条只说明新话题边界、下方未发送红色提示保留唯一一套连接动作，模型就绪时继续告知实际历史范围及目标渠道名称。

## 模型选择器中「标准」的当前含义

模型选择器与网关中显示的「标准」对应开发回退模型标识 `xtwork/standard`（定义于 `runtime/gateway.ts`）：仅在显式配置开发回退环境变量（`XTWORK_MODEL_UPSTREAM_URL`、`XTWORK_MODEL_UPSTREAM_MODEL`、`XTWORK_MODEL_UPSTREAM_KEY_FILE` 或 `XTWORK_DEV_FALLBACK=1`）且本机尚无任何已配置/启用渠道时由网关暴露，将请求转发到开发测试上游；一旦存在任意公司或个人渠道会自动隐藏，普通正式安装包中不会出现。本次改动完整保留原有模型选择器语义。

## 涉及代码位置

- 服务端只读策略与资格门控：`overlay/files/packages/shared/src/xtworkCompanyInvitation.ts`、`overlay/files/apps/server/src/xtwork/companyAccess.ts`、`overlay/files/apps/server/src/xtwork/modelChannelsRoutes.ts`、`runtime/channelManager.ts`、`overlay/files/apps/server/src/xtwork/legacyConversationImporter.ts`、`overlay/files/apps/server/src/xtwork/legacyImportRoutes.ts`、`overlay/files/apps/server/src/xtwork/xtworkQueuedModelGuard.test.ts`
- 前端模型就绪与提示条：`overlay/files/apps/web/src/components/xtwork/modelChannelsStore.ts`、`overlay/files/apps/web/src/components/xtwork/modelChannelsApi.ts`、`overlay/files/apps/web/src/components/chat/xtworkModelReadiness.ts`、`overlay/files/apps/web/src/components/chat/XtworkComposerReadinessBar.tsx`、`overlay/files/apps/web/src/components/chat/XtworkLegacyContinuationBar.tsx`、`overlay/files/apps/web/src/components/chat/XtworkZeroChannelBanner.tsx`、`overlay/files/apps/web/src/components/chat/XtworkCompanyBadge.tsx`、`overlay/files/apps/web/src/components/chat/companyBadge.css`、`overlay/files/apps/web/src/components/chat/XtworkInvitationClaimOverlay.tsx`、`overlay/files/apps/web/src/components/chat/useCompanyInvitationClaim.ts`、`overlay/files/apps/web/src/components/chat/xtworkInvitationClaim.css`、`overlay/files/apps/web/src/components/settings/XtworkChannelFormFields.tsx`、`overlay/files/apps/web/src/components/settings/XtworkOAuthLoginPanel.tsx`、`overlay/files/apps/web/src/components/settings/XtworkModelChannelsSettings.tsx`、`overlay/files/apps/web/src/components/settings/legacyImportClient.ts`
- 前端引导、个性化、新版变化与帮助入口：`overlay/files/apps/web/src/components/leader/ChiefNavigatorOnboardingGate.tsx`、`overlay/files/apps/web/src/components/onboarding/`、`overlay/files/apps/web/src/components/sidebar/XtworkHelpMenu.tsx`
- 上游最小补丁：`overlay/patches/076-xtwork-onboarding-and-send-guard.patch`、`overlay/patches/079-xtwork-send-guard-hardening.patch`、`overlay/patches/081-xtwork-onboarding-handoff-send.patch`、`overlay/patches/086-company-access-gate.patch`、`overlay/patches/093-company-invitation-feedback.patch`
