# Open Artifacts 集成（Phase 1 + Phase 2 + Phase 3）

Open Artifacts 是小瞳 Work 内置的可审阅交付物体系：讨论摘要、报告、演示文稿、表格、数据看板、白板、设计稿、设计系统、交互页面与动效视频统一产出为「作品（Artifact）」，在对话、领航员任务、多模型综合、作品库与团队协作频道中以结构化卡片呈现，支持预览、校验修复、评论、多格式导出以及局域网/中继实时协同编辑，而不是散落一地的散装文件。本文档涵盖 Phase 1、Phase 2 与 Phase 3 的完整架构、类型矩阵、安全边界、存储规则、四层执行模型与验证命令。

## 架构总览

### Phase 1：基础运行时、工具与生命周期

1. **内置运行时与守护进程**：服务器通过 `overlay/files/apps/server/src/xtwork/artifactsService.ts` 管理本机 Open Artifacts 守护进程连接（打包后运行时位于 `resources/open-artifacts`，经 `XTWORK_OPEN_ARTIFACTS_RUNTIME_DIR` 注入），并通过 `overlay/files/apps/server/src/xtwork/artifactsMcp.ts` 在 `/mcp` 注册三个面向模型的工具：`Artifact`、`ArtifactData`、`ArtifactComments`，以及两个内部钩子工具 `artifact__native_policy`（写盘前策略拦截）与 `artifact__report_writes`（写盘后回执，驱动自动吸附）。内部工具对 `tools/list` 隐藏，第三方插件被禁止占用 `artifact__` 前缀。
2. **回合生命周期**：`ProviderTurnStartService` 在每回合开始时挂载会话（失败不阻塞聊天）并把 `<open_artifacts_policy>` 指令块（含生效存储根目录与强制模式）拼入回合上下文；`RunFinalizationService` 在检查点捕获后异步运行执行器（`artifactsEnforcer.ts`）并把会话标记为 idle——任一步骤失败只记日志，绝不影响回合结束。
3. **Pi 宿主钩子**：Pi 运行时的 MCP 扩展在 `write`/`edit` 原生写盘工具调用前询问 `artifact__native_policy`，被拒绝即以结构化原因阻断；成功后向 `artifact__report_writes` 回执路径。策略查询失败（守护进程暂不可达）按放行处理，保证正常编辑不被拖累。三个作品工具直接进入 `directTools`，不会隐藏在 `tool_search` 之后。
4. **外部代理隔离**：委派给外部编程代理（Claude/Codex）的子进程统一注入 `OPEN_ARTIFACTS_PLUGIN="off"`（见 [外部 CLI 环境与隔离](external-cli-environment-and-trial-isolation.md)），避免其本地 Open Artifacts 插件与本机实例冲突。Pi 子进程环境过滤（`runtime/pi/launch-env.mjs`）显式继承该变量。

### Phase 2：团队快照、领航员与多模型综合、Layer 3 硬门禁

1. **团队只读快照与导出**：`teamHost.ts`、`teamService.ts` 与 `teamRoutes.ts` 暴露受鉴权的团队产物快照与导出接口（`/api/team/artifacts/:id/snapshot`、`/api/team/artifacts/:id/export` 及桌面端代理 `/api/xtwork/team/artifacts/:id/*`）。HTML 快照固定下发 `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; sandbox` 与 `X-Content-Type-Options: nosniff`，并在前端以 `<iframe sandbox="" srcDoc={...} />` 隔离预览；导出格式执行严格白名单校验。
2. **领航员（Navigator/Leader）与多模型综合**：领航员工作线程（见 [首席领航员](chief-navigator-v1.md)）与多模型讨论汇总（`SynthesizeArtifactsRequest`）属于强制类 A，统一由执行器产出并绑定 `leaderTaskId` / `discussionGroupId` 作品记录，在对话与团队时间线中直接展示作品卡片。
3. **Layer 3 硬门禁与受限自动修复**：回合结束后 `artifactsEnforcer.ts` 复核产出：缺失作品时自动封装（`auto_wrapped`）或自动吸附（`auto_adopted`）；对支持 `check` 的作品类型执行结构化校验并持久化 `ArtifactValidationReport`；校验失败或存在警告时可触发受限自动修复，修复回合上限固定为 `MAX_ARTIFACT_REPAIR_TURNS = 1`，防止无限修复循环。

### Phase 3：宿主能力桥、Doctor 诊断、作品库与团队实时协同编辑

1. **宿主能力桥（`sample` / `media` / `startSession`）**：宿主端向 Open Artifacts 运行时桥接模型采样（`sample`）、媒体资源处理（`media`）以及从作品一键发起/续接新会话（`ArtifactStartSessionRequest` / `ArtifactStartSessionResponse`），将作品编辑器内的二次创作无缝回流到小瞳工作区线程。
2. **Doctor 诊断（`ArtifactDoctorReport`）**：提供端到端健康自检（`ArtifactDoctorCheck`），集中核查守护进程连通性与版本、运行时目录、全部九种内置类型完整性（`bundledTypes` / `missingTypes`）、生效存储根目录、Windows 非 C 盘策略与活跃会话数，并输出可执行的修复提示（`fixHint`）。
3. **作品库、模板广场与安全目录导入导出（`artifactsLibrary.ts`）**：统一索引跨会话/跨项目的作品库，内置与已安装模板通过 `ArtifactTemplateSummary` 呈现；支持按目录批量导出与导入（`ArtifactTransferResult`），对目标目录执行与存储根目录同等强度的路径安全校验（拒绝相对路径、UNC/设备路径、符号链接逃逸与系统目录）。
4. **团队实时协同编辑（`teamArtifactCollabBridge.ts`）**：
   - **宿主侧 `TeamArtifactCollabHost`**：负责成员令牌鉴权、频道协同权限（`readonly` / `commenter` / `editor`）到查看者角色映射、写操作分级门禁、宿主本地动作封禁、客户端伪造头剥离、20 MiB 上传硬上限与撤销即时断链。
   - **成员侧 `MemberArtifactCollabBridge`**：在成员本机监听回环地址 `127.0.0.1:0`，将编辑器 iframe 的 HTTP 与 WebSocket 流量安全转发到宿主（LAN 或公网 Relay），本地静态分发打包的编辑器资源（`/_open-artifacts/*`），并在 Relay 模式下对存在态/光标更新执行合并限流。
   - **前端团队工作区集成**：`teamApiClient.ts`、`TeamMessageRow.tsx`、`TeamSideDrawer.tsx` 与 `XtworkTeamView.tsx` 提供频道协作权限徽标（图标+文字）、托管者三档权限切换、成员只读权限提示以及实时协同编辑器弹层（含角色/传输方式徽标、系统浏览器打开、WebView2 旧内核降级与 `page` 只读沙箱强制回退）。

## 九种作品类型矩阵

全部九种内置类型均由 `scripts/desktop-packaging.mjs` 中的 `OPEN_ARTIFACTS_PACKAGED_TYPES` 打包进桌面应用（仓库不变量检查强制包含 `motion` 不得被剔除）。文档技能（`docx`/`xlsx`/`pptx`/`pdf`，见 [文档技能来源说明](document-skills-provenance.md)）仅用于对用户既有 Office/PDF 二进制文件做原位编辑与提取；新建交付物一律走 Open Artifacts。

| 类型 ID | 中文名 | 英文名 | 支持导出格式 | `check` 校验 | 团队频道协作支持 |
| --- | --- | --- | --- | --- | --- |
| `docs` | 文档 | Docs | `markdown`, `txt`, `docx`, `pdf`, `html`, `zip` | 否 | 支持实时协同（只读 / 评论 / 编辑） |
| `slides` | 演示文稿 | Slides | `pdf`, `pptx`, `html`, `png` | 是 | 支持实时协同（只读 / 评论 / 编辑） |
| `sheets` | 表格 | Sheets | `xlsx`, `csv`, `zip` | 否 | 支持实时协同（只读 / 评论 / 编辑） |
| `data` | 数据看板 | Data | `pdf`, `html`, `json`, `zip` | 否 | 支持实时协同（只读 / 评论 / 编辑） |
| `whiteboard` | 白板 | Whiteboard | `png`, `gif`, `mp4`, `zip` | 否 | 支持实时协同（只读 / 评论 / 编辑） |
| `design` | 设计稿 | Design | `png`, `jpeg`, `pdf`, `html`, `zip` | 是 | 支持实时协同（只读 / 评论 / 编辑） |
| `design-system` | 设计系统 | Design System | `zip` | 是 | 支持实时协同（只读 / 评论 / 编辑） |
| `page` | 交互页面 | Page | `html`, `zip` | 否 | **仅只读沙箱**（`sandbox=""` 快照预览，禁止实时协同） |
| `motion` | 动效视频 | Motion | `mp4`, `gif`, `mov`, `html`, `zip` | 否 | 支持实时协同（只读 / 评论 / 编辑） |

## 团队实时协同编辑安全边界

团队协作路由详见 [团队频道与中继](team-channels-and-relay.md)。在实时协同编辑场景下，宿主与成员桥接层共同执行以下不可绕过的硬性安全边界：

1. **宿主令牌到角色映射**：成员请求必须携带有效的 `Authorization: Bearer <token>`（WebSocket 升级支持 `?token=`）。`TeamArtifactCollabHost.authenticate` 仅依据宿主数据库解析成员身份与目标产物所属频道的 `artifactCollabMode`：
   - `readonly` → `viewer`（仅允许 `GET`/`HEAD`/`OPTIONS`，所有写操作返回 `403 COLLAB_READ_ONLY`）；
   - `commenter`（默认）→ `commenter`（仅允许向 `/_api/comments`、`/_api/presence`、`/_api/room/emit` 写入，其余文档变更返回 `403 COLLAB_COMMENTER_ONLY`）；
   - `editor` → `editor`（允许文档读写变更，仍受宿主本地动作封禁约束）。
   - 缺少令牌返回 `401 MISSING_TOKEN`，伪造或已撤销令牌返回 `403`，未关联到团队频道的作品返回 `403 ARTIFACT_CHANNEL_FORBIDDEN`。
2. **零回环提权（Zero Loopback Owner Escalation）**：成员桥接或中继到达宿主时源地址可能为 `127.0.0.1`，但绝不允许借此获得本机所有者权限。`sanitizeCollabForwardHeaders` 无条件剥离客户端携带的 `x-oa-owner`、`x-oa-guest`、`x-oa-viewer-id`、`x-oa-viewer-name`、`x-oa-viewer-role`、`x-forwarded-for`、`x-forwarded-host`、`x-forwarded-proto`、`x-real-ip`、`cookie` 与 `authorization`，随后由宿主强制覆写派生的 `x-oa-viewer-id`、`x-oa-viewer-name` 与 `x-oa-viewer-role`（成员角色永远不会是 `owner`）。
3. **宿主本地动作封禁**：即使频道处于 `editor` 模式，`classifyCollabWrite` 与 `isHostLocalActionBlocked` 仍强制拒绝所有会触及宿主本机文件、进程、浏览器或代理的接口，返回 `403 COLLAB_HOST_ACTION_FORBIDDEN`：
   - 前缀封禁：`/_api/download`、`/_api/open-folder`、`/_api/host`、`/_api/mcp`、`/_api/chrome`、`/_api/browser`、`/_api/share`、`/_api/lan`；
   - 精确路径封禁：`/_api/agent/send`、`/_api/comments/send`、`/_api/data/refresh`。
4. **`page` 类型只读沙箱强制执行**：交互页面可能包含任意交互脚本，团队频道中一律不开放实时协同编辑。`openArtifactCollabSession` 对 `artifactType === "page"` 固定返回 `{ collaborative: false, pageReadOnlySandbox: true, bridgeUrl: null, role: "viewer" }`；任何针对 `page` 产物的协同 HTTP 代理请求返回 `403 COLLAB_PAGE_READONLY`，WebSocket 升级以 `403` 拒绝。
5. **`4001` 撤销即时断链**：当托管者撤销某成员资格（`revokeMember`）时，`TeamHost.disconnectMember` 同步调用 `TeamArtifactCollabHost.disconnectMember`，立即以 WebSocket 关闭码 `4001`（`COLLAB_WS_CLOSE_REVOKED`）关闭该成员的全部协同与团队 WebSocket 连接，随后所有 HTTP/WS 请求均被拒绝。
6. **`<= 20 MiB` 上传上限**：单次协同上传体受 `ARTIFACT_COLLAB_MAX_UPLOAD_BYTES`（20 MiB）严格限制。`TeamArtifactCollabHost` 同时检查请求头 `Content-Length` 与流式分片累计字节数，任一超限即终止读取并返回 `413 COLLAB_UPLOAD_TOO_LARGE`。
7. **Relay 存在态/光标合并限流与静态资源防穿越**：
   - 公网中继传输（`transport === "relay"`）下，`MemberArtifactCollabBridge` 拦截高频 `POST /_api/presence` 与 `POST /_api/room/emit`，立即向本地编辑器返回 `202`，并交由 `RelayPresenceThrottler` 以 **350 ms 合并窗口**与 **120 req/min 预算**（`COLLAB_RELAY_PRESENCE_BUDGET_PER_MINUTE`）合并转发最新载荷，严格控制在 Relay 的 **240 req/min** 限流上限（`COLLAB_RELAY_RATE_LIMIT_PER_MINUTE`）之内。
   - 本地编辑器静态资源路由 `/_open-artifacts/*` 仅接受回环请求，并经 `realpathSync` 校验规范路径严格位于静态根目录内，拒绝 `..`、编码穿越与越界符号链接。

## 存储路径规则与隐私边界

- **项目工作区（POSIX）**：默认落在 `<workspaceRoot>/.xtwork/artifacts/`；无项目草稿工作区落在会话目录 `outputs/artifacts/`，与 [无项目工作区](no-project-workspace.md) 的 `outputs/` 约定一致。
- **Windows 非 C 盘优选**：自动扫描可写、剩余空间充足的非 C 盘固定盘符，默认落盘到 `<Drive>:\XtworkArtifacts`；若无可用非 C 盘则回退到用户文档目录。
- **路径与导入导出安全校验**：自定义根目录、项目级覆盖（`projectOverrides`）以及 Phase 3 作品库目录导入/导出统一拒绝相对路径、`..` 目录穿越、空字节、UNC 路径（`\\server\share`）、设备路径（`\\?\`）、符号链接越界以及系统目录（POSIX `/System`、`/usr`、`/bin`、`/sbin`、`/etc`、`/var`、`/Library`；Windows `C:\Windows`、`Program Files`、`Program Files (x86)`、`ProgramData`），详见 `artifactsStorage.ts`、`artifactsLibrary.ts` 与 [数据与隐私](data-and-privacy.md)。
- **隐私与隔离开关**：作品数据仅存本机，统计上报环境变量固定为 `OPEN_ARTIFACTS_STATISTICS="off"`；外部代理子进程固定注入 `OPEN_ARTIFACTS_PLUGIN="off"`，仓库不变量检查强制两项不得放开。

## 四层强制执行模型（4-Layer Enforcement）

小瞳 Work 对 Open Artifacts 采用分层纵深执行，而非单点提示词约束：

1. **Layer 1 — 回合策略提示词**：每回合向模型注入 `<open_artifacts_policy>`，声明生效根目录、强制档位与强制类 A 规则：
   - **balanced（默认）**：约 1200 字且含多级标题/表格/Mermaid 图的总结与报告必须产出作品；
   - **strict**：约 400 字且含任意标题/表格/5 项以上列表/Mermaid 图即触发；
   - **强制类 A**：团队频道总结、多模型综合、领航员工作线程报告在任意档位下均必须产出作品。
2. **Layer 2 — Pi 原生写盘拦截与回执**：Pi 扩展在 `write`/`edit` 执行前调用 `artifact__native_policy` 阻止把应为作品的富文本/交付物直接写成散装文件；合法写入完成后向 `artifact__report_writes` 上报路径以供自动吸附。
3. **Layer 3 — 回合后执行器硬门禁与受限自动修复**：回合结束由 `artifactsEnforcer.ts` 兜底检查产出（缺失即 `auto_wrapped`/`auto_adopted`），对可校验类型运行 `check`，并在未通过时按 `MAX_ARTIFACT_REPAIR_TURNS = 1` 上限执行受限自动修复。
4. **Layer 4 — UI / 团队 / 作品库呈现与 Doctor 核验**：对话卡片、作品库、团队频道卡片（含协作权限徽标、只读沙箱与实时协同窗口，遵循 [UI 编排与体验治理](ui-choreography-and-ux-polish.md)）及 `ArtifactDoctorReport` 自检共同向用户暴露完整状态、诊断条目与一键修复/导出入口。

## 评论唤醒与 owner-only 安全

用户在作品页面上写评论可唤醒宿主代理继续修改。只有本机所有者（`owner`）的评论可触发代理唤醒并注入回合；团队成员、访客、外链或匿名来源的评论在协同桥接层同时受到 `/_api/comments/send` 与 `/_api/agent/send` 封禁保护，绝不直接唤醒宿主代理或拼接进受信任 prompt——这是防御 prompt injection 的硬性边界。

## WebView2 旧内核回退

Windows 端单人作品面板与团队实时协同弹层均检测 Chromium 主版本（`isLegacyWebView2Chromium`）：当 WebView2 运行时低于 Chromium 110（见 [Windows WebView2 兼容](windows-webview2-compatibility.md)）时，自动降级为卡片 +「在系统浏览器中打开」按钮 + 只读沙箱快照回退，同时前端新增代码避免使用 `??=`、`Array.prototype.at` 等 Chromium 110+ 语法路径，保证列表、权限切换与外部浏览器协作始终可用。

## 验证命令

```bash
node scripts/prepare.mjs
node scripts/check-docs.mjs
node scripts/check-repo-invariants.mjs --diff HEAD
node scripts/check-all.mjs --diff HEAD
node open-artifacts-kit/build.mjs && node --test open-artifacts-kit/open-artifacts-kit.test.mjs
cd .build/t3code/apps/server && pnpm exec vitest run src/xtwork/teamArtifacts.test.ts src/xtwork/teamArtifactCollab.test.ts src/xtwork/artifactsRoutes.test.ts src/xtwork/artifactsService.test.ts src/xtwork/artifactsStorage.test.ts
cd plugin-host && go vet ./... && go test -race ./...
cd shell && go vet ./... && go test ./...
```

关键不变量：`LICENSE.open-artifacts` / `NOTICE.open-artifacts` 必须存在；`artifactsService.ts` 固定 `OPEN_ARTIFACTS_STATISTICS: "off"`；`launch-env.mjs` 继承 `OPEN_ARTIFACTS_PLUGIN`；`OPEN_ARTIFACTS_PACKAGED_TYPES` 含全部九种类型（包括 `motion`）。桌面打包由 `scripts/build-desktop.mjs` 经 `stageOpenArtifactsRuntime` 复制许可文件并按九种类型打包运行时；本地非打包构建缺少 `@openartifactsai/cli` 运行时时只打印警告、许可文件照常落位。
