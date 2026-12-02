# ADR-016 · 应用内意见箱、脱敏会话诊断与反馈中转通道

- **Date** 2026-12-02
- **Status** Accepted
- **Evidence** Confirmed

## Context

小瞳 Work v2 已面向内部团队与早期体验用户开放桌面 Alpha 预览。现行仓库的错误提示与“关于”页仅指向外部 GitHub Issues 链接，普通用户在遇到模型异常、交互缺陷或新功能诉求时缺少应用内闭环通道，也无法在不暴露 API Key、会话 Token 与本地路径的前提下安全附带问题会话的诊断上下文。

同时，产品遵循“不引入自建账号体系、默认零静默遥测、上游只做薄补丁”的既定边界（见 [ADR-001](001-desktop-architecture.md)、[ADR-004](004-general-task-experience.md)、[ADR-012](012-xiaotong-model-channels-and-coding-agents.md)）。因此需要一套既能让用户在桌面端直接查看团队意见箱、提交截图与回复、验收签收，又能将公开反馈与私有诊断包物理隔离的反馈通道。

## Problem

在无独立用户数据库且保持客户端轻量的前提下，必须明确四项核心取舍：

1. 公开意见看板、回复、维护者备注与版本更新日志的单一真值源放在哪里；
2. 如何在不把敏感凭据、个人路径或会话正文泄露到公开 Issue 的前提下，支持用户按次勾选上传会话诊断包；
3. 客户端在未登录企业微信时如何识别“我提交的反馈”并授权验收签收，同时对已登录企业微信的内部成员展示团队署名；
4. 如何让 Agent 在对话中协助整理反馈草稿，同时确保绝不越权自动外发或绕过本地桌面用户的最终审阅。

## Considered Alternatives

1. **直接从客户端调用 GitHub Issues API**
   - 缺点：需要用户各自配置 GitHub 账号或把写入凭据下发到客户端，既抬高非工程用户门槛，也无法提供公开/私有分层的诊断包存储与按设备限流。
2. **自建关系型后端与账号体系**
   - 缺点：引入独立的服务器运维、登录态同步与备份负担，与当前阶段零账号、轻量部署的原则冲突。
3. **GitHub Issues 作为公开真值源 + Cloudflare Workers / KV / R2 无状态代理 + 本地 Effect 服务与薄补丁集成（采用）**
   - 优点：公开议题、回复、标签状态机、维护者备注与 Release 更新日志直接复用 GitHub Issues 与 Releases 生态；Cloudflare Workers 无服务器部署成本低；R2 前缀隔离加 30 天生命周期规则天然满足私有诊断包短期留存与开发者离线拉取。

## Decision

采用四层解耦的 Feedback Channel 架构，并通过单一薄补丁 `overlay/patches/051-feedback-channel.patch` 接入上游 T3 服务端与前端：

### 1. 公开真值源与 Cloudflare Workers 中转层（`feedback-worker/`）

- **公开数据真值源**：专用仓库 `oulkurt/Xtwork-v2-feedback`（由 `overlay/brand/brand.json` 的 `feedbackRepository` 与 `XTWORK_FEEDBACK_REPOSITORY` 配置）的 GitHub Issues 与 Releases 保存公开反馈、回复、维护者说明、带规范 JSON HMAC-SHA256 签名校验的签收标记（`<!-- xtwork-signoff:... -->`）与版本更新日志。所有用户提交的标题、正文与回复在入站时递归剥离 `<!-- xtwork-... -->` 标记，回复评论绝不参与签收解析，公开匿名请求强制写入 `isCompanyMember: false`；签收功能强制要求配置 `INSTALL_ID_SALT`（缺失时 `POST /signoff` 返回 `503` 且解析层 fail-closed 忽略一切无签名/无效签名标记），并在单议题分布式锁（45 秒租约、严格单调 `leaseToken` 校验与 15 秒请求超时上限，写 GitHub 前二次确认租约有效）保护下先写 GitHub 评论成功后再以 best-effort 方式写 KV 与清缓存；若首次写 KV 短暂失败，重试读到 GitHub 已验签标记时自动补写 KV 并清理看板缓存，重复或并发签收均保持幂等。
- **Workers 代理与缓存**：`feedback-worker/` 提供 `/v1/health`、`/v1/feedback`（支持 `?refresh=1` 强制刷新）、`/v1/feedback/:number`、`/v1/feedback/:number/replies`、`/v1/feedback/:number/signoff`、`/v1/diagnostics`、`/media/:key` 与 `/v1/webhooks/github`；默认端点 `https://feedback.skykale.cn`（可经 `XTWORK_FEEDBACK_API_URL` 覆盖）。
- **Durable Object 与 KV 职责**：`FEEDBACK_COORDINATOR` Durable Object 提供单线程原子多桶限流（客户端 IP 与设备 ID 均经加盐 SHA-256 哈希后落键，绝不持久化原始 IP，过期计数在后续检查中同步清理出 DO 持久化存储；提交 8 次/小时、回复 20 次/小时、签收 20 次/小时、诊断包 10 次/小时；已绑定 DO 时 RPC 短暂异常重试一次后 fail-closed 返回 `503`，不降级为未共享的 isolate 计数）及按议题粒度的分布式签收互斥锁；未绑定 DO 时限流回退到 isolate 串行锁与 KV 容错路径。`FEEDBACK_KV` 缓存看板快照、GitHub App 安装令牌以及签收即时态，且所有看板缓存写入与删除均做 best-effort 容错以抵御 KV 每键每秒 1 次写入限流。
- **R2 物理前缀隔离与 30 天 TTL**：
  - 公开截图存储在 `media/<key>`，经 `GET /media/:key` 严格正则校验并附带 `nosniff` 与不可变缓存头返回；
  - 私有会话诊断包（`<= 8 MiB` gzip）存储在 `private-diagnostics/<diagnosticId>.json.gz`，**不暴露任何 HTTP 读取端点**，仅通过 R2 生命周期规则在 30 天后自动销毁；
  - 公开 GitHub Issue 仅记录不透明的 `diagnosticId` 标识，不包含任何会话原文或文件片段。

### 2. 本地脱敏导出、身份解析与服务端边界（`overlay/files/apps/server/src/xtwork/`）

- **本地脱敏器（`feedbackRedactor.ts`）与会话导出器（`feedbackSessionExporter.ts`）**：所有诊断包（含线程元数据、事件摘要、可选对话文本、Pi 会话片段与近端错误日志）均在离开本机前完成密钥、Bearer Token、含转义引号或重复键/跨行前缀的 JSON 凭据、JSON 对象属性名中的敏感路径、多段 Cookie 头、私钥、环境变量值及本机用户目录路径脱敏；提交弹窗中“附带会话诊断包”与“包含完整对话文本”均严格默认关闭，关联会话下拉框将内部引擎标识映射为可读品牌名，需用户按次手动勾选并可在发送前实时展开预览脱敏后的每个文件与脱敏计数。
- **身份解析与离线兜底（`feedbackService.ts`、`feedbackRoutes.ts`）**：
  - 每台设备在 `<数据目录>/feedback-profile.json` 持久化 32 位十六进制 `installId`、用户自定义 `nickname` 与最近本地提交记录；
  - 已登录企业微信公司渠道（读取 `XtworkModelChannels` 的 `companyAuth` 状态）时本机优先显示企业成员实名，未登录时使用本地昵称或默认名「小瞳用户」；
  - 中转服务不可达时，看板优雅降级为 `local-fallback` 离线视图，提交接口返回 `503` 并附带预填分类与正文（不含诊断数据）的 GitHub Issue 直链；
  - `/api/xtwork/feedback/*` 强制校验本机 Bearer Token，统一采用规范复数路径与包装响应（`POST /profile` → `{ identity }`、`GET /items/:number` → `{ item }`、`GET/DELETE /drafts/:draftId` → `{ draft }`、`POST /diagnostic/preview`）；写操作、`POST /diagnostic/preview` 与 `GET/DELETE /drafts/:draftId` 均严格限定 `desktop-bootstrap` 会话且具备 `AuthOrchestrationOperateScope`，非本地操作会话访问 `GET /bootstrap` 时自动抹除 `installId`、`recentThreads` 与 `drafts`。

### 3. Agent 草稿工具与安全隔离（`feedbackMcp.ts`）

- 在 T3 会话 MCP 服务中注册 `app__prepare_feedback` 工具，并在 `XtworkPluginMcp.visibilityLayer` 中豁免该工具，由 `XtworkFeedbackMcp.visibilityLayer` 独立控制可见性。
- 该工具在 MCP 边界对 Agent 传入的 `title`、`body` 与 `errorSummary` 先执行 `redactSensitiveText` 脱敏，再仅在本地内存创建待审阅草稿（`source: "agent"`）并返回结构化回执，**绝不自动提交远程反馈或上传任何会话诊断数据**，且不会将 `errorSummary` 自动拼接进公开反馈正文。
- IM 受保护线程（含群聊与领航员受保护会话）与外部 MCP 客户端在 `visibilityLayer` 与工具处理器双重 fail-closed 拒绝调用。

### 4. 桌面界面入口与薄补丁接入（`051-feedback-channel.patch`）

- **设置独立分区**：在「设置 → 意见箱」（`/settings/feedback`）提供四列看板/列表切换（窄屏容器整体纵向滚动、列表标题采用语义按钮支持键盘回车打开）、周/月/全量贡献榜、关键词与分类筛选、带焦点管理与无障碍标签的截图灯箱、详情回复、创作者验收签收条码章、更新日志弹窗、内联昵称编辑与极简单输入框「提议」弹窗（自动聚焦、`⌘ Enter` / `Ctrl Enter` 快捷提交、按首行或首句无感拆分标题与正文、默认收起为小胶囊的「附带会话诊断」渐进披露，离线或提交失败时再提供 GitHub Issue 兜底链接）。普通模式与开发者模式均可见，不依赖工作区/环境作用域。
- **对话内三大快捷入口**：
  1. `PluginActionReceipt` 渲染 `app__prepare_feedback` 草稿回执卡片，在路由器可用时点击「查看并提交反馈」跳转 `/settings/feedback?draftId=<id>&compose=1`；
  2. 非 ChatGPT 配额类的 `ThreadErrorBanner`（经 `ChatBannerLane`）在路由器可用时提供「反馈此问题」按钮，仅携带 `threadId` 与 `fromError=1` 进入提交弹窗，不在 URL 或公开正文中带入原始报错文本；
  3. 会话操作菜单（`threadActionMenu.logic.ts`、`useThreadActionMenu.ts` 与侧栏线程右键菜单 `Sidebar.tsx`）新增「反馈此对话」（只读客户端同样可用），携带 `threadId` 打开提交弹窗。
- **维护者离线诊断拉取**：仓库脚本 `scripts/fetch-diag.mjs` 使用运维侧 R2 凭据按 `diagnosticId` 拉取并解压 `private-diagnostics/<diagnosticId>.json.gz`，支持 `--out` 落盘与 `--summary` 仅输出摘要。

### 5. 部署步骤与上线状态

已完成生产部署与全链路验证（2026-12-02）：

1. 公开仓库 `oulkurt/Xtwork-v2-feedback` 已创建并初始化 `README.md` 及 8 个标准标签（`public-feedback`、`kind:bug`、`kind:improvement`、`kind:feature`、`status:proposed`、`status:accepted`、`status:resolved`、`status:declined`）；
2. Cloudflare 已创建 `FEEDBACK_KV` 命名空间（`feccbdfefd6b4db489c9cd11255ba603`）、`xtwork-feedback` R2 存储桶与 `private-diagnostics/` 30 天自动过期规则 `expire-private-diagnostics`，并在 `feedback-worker/wrangler.toml` 绑定 `FEEDBACK_COORDINATOR` Durable Object（`v1` SQLite migration）与自定义域名 `feedback.skykale.cn`；
3. 已通过 `wrangler secret put` 注入仅限 `oulkurt/Xtwork-v2-feedback` 的细粒度 `GITHUB_TOKEN`、`GITHUB_WEBHOOK_SECRET` 与必填 `INSTALL_ID_SALT`（支持后续随时切换为 GitHub App 凭据 `GITHUB_APP_ID` / `GITHUB_APP_INSTALLATION_ID` / `GITHUB_APP_PRIVATE_KEY`）；
4. 已在 `oulkurt/Xtwork-v2-feedback` 注册指向 `https://feedback.skykale.cn/v1/webhooks/github` 的 Webhook（订阅 `issues`、`issue_comment`、`release`），GitHub `ping` 投递实测返回 `200 OK`；
5. 线上接口实测通过：`GET /v1/health` 与 `GET /v1/feedback` 返回 `200`，`GET /media/..%2fprivate-diagnostics%2f...` 与 `/media/private-diagnostics/...` 返回 `404`，未签名 `POST /v1/webhooks/github` 返回 `401`。完整运维命令详见 [feedback-worker 说明](../../feedback-worker/README.md)。

## Consequences and Trade-offs

- **收益**：桌面端普通用户与团队成员无需离开应用或注册 GitHub 账号即可提交反馈、追踪进度并验收签收；脱敏诊断包与公开 Issue 严格物理隔离且 30 天自动清理，大幅降低排障成本同时守住隐私红线；上游改动收口在单个 14 文件的薄补丁 `051-feedback-channel.patch` 中。
- **代价**：远程同步依赖 Cloudflare Workers 与 GitHub API 可用性（已由 `local-fallback` 与预填 GitHub Issue 链接兜底）；跨设备不共享 `installId`（非企业微信成员更换设备后不自动继承旧设备的“我的提议”签收权）；`app__prepare_feedback` 草稿保存在服务端内存中，服务重启后清空。

## Migration Implications

- 新增本地状态文件 `<数据目录>/feedback-profile.json`，首次访问意见箱时自动初始化，不修改已有 SQLite 表结构，无破坏性迁移。
- 发布构建在 `overlay/brand/brand.json` 中携带默认 `feedbackApiUrl` 与 `feedbackRepository`，开发与私有部署可通过环境变量 `XTWORK_FEEDBACK_API_URL` 与 `XTWORK_FEEDBACK_REPOSITORY` 覆盖。

## Related Decisions

- [决策索引](../../DECISIONS.md)
- [ADR-001 · 桌面与服务端架构](001-desktop-architecture.md)
- [ADR-004 · 通用任务体验与开发者开关](004-general-task-experience.md)
- [ADR-010 · 插件 v2 运行时与对话回执](010-plugin-v2-runtime.md)
- [ADR-012 · 小瞳模型渠道与外部编码 Agent](012-xiaotong-model-channels-and-coding-agents.md)
- [补丁台账](../plan/02-上游与改造层.md#4-实建补丁台账as-built)
