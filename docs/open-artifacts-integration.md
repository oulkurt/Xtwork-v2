# Open Artifacts 集成（Phase 1 MVP)

Open Artifacts 是小瞳 Work 内置的可审阅交付物体系:讨论摘要、报告、演示文稿、表格、数据看板、白板、设计稿、设计系统、交互页面与动效视频统一产出为「作品(Artifact)」,在对话中以卡片呈现、可评论、可导出,而不是散落一地的散装文件。本文档说明 Phase 1(MVP)的架构、存储规则、执行约束与验证方式。

## 架构总览

Phase 1 由四层组成:

1. **内置运行时与工具**:服务器通过 `apps/server/src/xtwork/artifactsService.ts` 管理本机 Open Artifacts 守护进程连接(打包后运行时位于 `resources/open-artifacts`,经 `XTWORK_OPEN_ARTIFACTS_RUNTIME_DIR` 注入),并通过 `artifactsMcp.ts` 在 `/mcp` 注册三个面向模型的工具:`Artifact`、`ArtifactData`、`ArtifactComments`,以及两个内部钩子工具 `artifact__native_policy`(写盘前策略拦截)与 `artifact__report_writes`(写盘后回执,驱动自动吸附)。内部工具对 `tools/list` 隐藏,第三方插件被禁止占用 `artifact__` 前缀。
2. **回合生命周期**:`ProviderTurnStartService` 在每回合开始时挂载会话(失败不阻塞聊天)并把 `<open_artifacts_policy>` 指令块(含生效存储根目录与强制模式)拼入回合上下文;`RunFinalizationService` 在检查点捕获后异步运行执行器(`artifactsEnforcer.ts`)并把会话标记为 idle——任一步骤失败只记日志,绝不影响回合结束。
3. **Pi 宿主钩子**:Pi 运行时的 MCP 扩展(`packages/provider-pi/src/server/mcpExtensionSource.ts`)在 `write`/`edit` 原生写盘工具调用前询问 `artifact__native_policy`,被拒绝即以结构化原因阻断;成功后向 `artifact__report_writes` 回执路径。策略查询失败(守护进程暂不可达)按放行处理,保证正常编辑不被拖累。三个作品工具直接进入 `directTools`,不会隐藏在 `tool_search` 之后。
4. **外部代理隔离**:委派给外部编程代理(Claude/Codex)的子进程统一注入 `OPEN_ARTIFACTS_PLUGIN=off`,避免其本地 Open Artifacts 插件与本机实例冲突。Pi 子进程环境过滤(`runtime/pi/launch-env.mjs`)显式继承该变量。

## 九种作品类型

`docs`、`slides`、`sheets`、`data`、`whiteboard`、`design`、`design-system`、`page`、`motion` 全部九种类型都打包进桌面应用(`scripts/desktop-packaging.mjs` 的 `OPEN_ARTIFACTS_PACKAGED_TYPES`,仓库不变量检查强制 `"motion"` 不得被意外剔除)。文档技能(`docx`/`xlsx`/`pptx`/`pdf`)被收窄为对用户既有 Office/PDF 二进制文件的原位编辑与提取;新建文档/演示/表格一律走 Open Artifacts,`guizang-ppt-skill` 默认禁用(用户可在技能设置中显式重新启用)。

## 存储路径规则

- **项目工作区(POSIX)**:默认落在 `<workspaceRoot>/.xtwork/artifacts/`;无项目草稿工作区落在会话目录 `outputs/artifacts/`,与 [无项目工作区](no-project-workspace.md) 的 `outputs/` 约定一致。
- **Windows**:默认选择非 C 盘的固定盘符下的 `XtworkArtifacts` 目录(检测可写、剩余空间充足的盘),没有可用非 C 盘时回退文档目录;系统目录(`C:\Windows`、`Program Files`、`ProgramData` 等)一律拒绝。用户在设置中可自定义根目录,并可按项目覆盖(`projectOverrides`);自定义路径校验拒绝相对路径、`..` 穿越与系统目录,详见 `artifactsStorage.ts` 与 [数据与隐私](data-and-privacy.md)。
- **隐私边界**:作品文件保存在本机用户可见目录,服务统计上报(`OPEN_ARTIFACTS_STATISTICS`)被固定为 `"off"`,仓库不变量检查强制该项不得放开。

## 执行约束:balanced / strict

设置中的 `enforcementMode` 有两个档位:

- **balanced(默认)**:约 1200 字且含多级标题/表格/Mermaid 图的总结与报告必须产出作品;
- **strict**:约 400 字且含任意标题/表格/5 项以上列表/Mermaid 图即触发。

回合指令块向模型声明当前模式、阈值与落盘根目录;回合结束时执行器复核产出,缺失时按模式兜底(自动包装/吸附),并在会话卡片上给出提示。强制类 A(团队/多模型/子任务汇总、领航员工作线程报告)在任何模式下都必须产出 `docs` 或匹配类型作品。

## 评论唤醒与 owner-only 安全

用户在作品页面上写评论会唤醒宿主代理继续修改。只有会话所有者(owner)的评论可以触发唤醒并注入回合;访客、外链或匿名来源的评论只会记为未信任输入、在对话中提示,绝不直接注入指令,也不携带原作者文本拼接进 prompt——这是对 prompt injection 的硬性边界。

## WebView2 旧内核回退

Windows 端作品卡片在内嵌预览中使用现代前端特性;当 WebView2 运行时低于 Chromium 110(见 [Windows WebView2 兼容](windows-webview2-compatibility.md))时降级为卡片+系统浏览器打开,不使用 `??=`、`Array.prototype.at` 等 110+ 语法路径,保证卡片列表与操作按钮始终可用。

## 验证命令

```bash
node scripts/prepare.mjs
node scripts/check-all.mjs --diff HEAD
node scripts/check-repo-invariants.mjs --diff HEAD
node open-artifacts-kit/build.mjs && node --test open-artifacts-kit/open-artifacts-kit.test.mjs
cd shell && go vet ./... && go test ./...
```

关键不变量:`LICENSE.open-artifacts`/`NOTICE.open-artifacts` 必须存在;`artifactsService.ts` 固定 `OPEN_ARTIFACTS_STATISTICS: "off"`;`launch-env.mjs` 继承 `OPEN_ARTIFACTS_PLUGIN`;`OPEN_ARTIFACTS_PACKAGED_TYPES` 含全部九种类型(包括 `motion`)。桌面打包由 `scripts/build-desktop.mjs` 经 `stageOpenArtifactsRuntime` 复制许可文件并按九种类型打包运行时;本地非打包构建缺少 `@openartifactsai/cli` 运行时时只打印警告、许可文件照常落位。
