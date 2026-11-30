# ADR-007 · 冻结插件的通信、授权与持久化边界

- **Date** 2026-11-19（2026-11-30 同步 M2/M3 实现状态）
- **Status** Accepted（`PD-01` 公开插件契约已冻结，macOS `.app` 打包端到端验收已通过；Windows 独立打包验收按平台交付执行）
- **Evidence** Confirmed · M2 插件运行时与 M3 三款内置插件代码、单元/集成/浏览器测试、`PD-01` 冻结契约文档（[plugin-contract-v2.md](../plugin-contract-v2.md)）及 macOS 实包界面/宿主验收已在本分支完成；Windows 独立端到端验收待执行。

## Context

moejs 和首发内置插件范围已经明确。规划提出由 T3 服务端监管 Go 插件宿主，再由宿主监管每个插件的 worker。开放的宿主能力、插件视图和存储都需要可验证的接口。 [插件系统设计](../plan/05-插件系统.md) · [桌面预览待办](https://github.com/oulkurt/Xtwork-v2/blob/488b882a6e6d24b379384b33eb6cec667574c2f5/doc/desktop-foundation.md#待办插件)

## Problem

内置插件需要稳定地接入对话和界面。需要明确谁能调用工具、谁能读写数据，以及第一版接口是否承诺向后兼容。

## Considered Alternatives

- 由 T3 持有插件桥与宿主，在服务端适配 MCP、上下文和事件，沿用预览验证过的最小通路。
- 延续旧版壳内宿主。当前规划认为会话、工具和持久化集中在 T3，因此倾向服务端侧。
- 视图草案采用独立源承载。预览采用 `srcDoc` 沙箱 iframe，受信父页面转发有限消息。正式槽位和通信接口尚待验收。 [宿主位置依据](../plan/01-架构.md#4-为什么插件宿主挂在服务端下而不是外壳下) · [视图实现](https://github.com/oulkurt/Xtwork-v2/blob/488b882a6e6d24b379384b33eb6cec667574c2f5/overlay/files/apps/web/src/components/plugins/TodoPanel.tsx)

## Decision

已冻结边界是由 T3 负责会话鉴权、MCP 和 UI 接入，Go 宿主负责解析 manifest、裁决能力、监管 worker 和写入插件数据（正式契约规范见 [plugin-contract-v2.md](../plugin-contract-v2.md)）。规划要求插件通过宿主申请能力，把文件、网络、进程和凭据的原始权限留在受信代码。第三方插件扩展边界仍受 `registry.json` 与 `fs.folder` 授权约束，IM 远程连接已由 [ADR-011](011-mingle-im-bridge.md) 独立为 T3 侧受信 `im-bridge` 服务，保持 moejs 沙箱零网络与零凭据边界。 [插件设计](../plan/05-插件系统.md) · [v2 插件契约](../plugin-contract-v2.md) · [待决策事项](../../DECISIONS.md#pending-decisions)

## Consequences and Trade-offs

- T3 → Go 宿主使用 stdio JSONL 请求与异步事件推送（`server.notify` / `server.viewsNotify` / `server.snapshotChanged`），Go 宿主 → worker 使用版本 `1.3` 信封，内置插件（`todo`、`calendar`、`obsidian`）清单已统一迁至 `api: 2`（见 [ADR-010](010-plugin-v2-runtime.md)）。桌面 `confirm: true` 调用由 `XtworkPluginApprovals` 与 `PluginApprovalBanner` 在对话内联挂起审批，IM/受保护线程由 `XtworkImMcp` 仅放行 `app__current_time` 与 `todo__*`。 [T3 插件桥](../../overlay/files/apps/server/src/mcp/XtworkPluginHost.ts) · [worker 客户端](../../plugin-host/worker_client.go) · [待办 manifest](../../plugins/todo/plugin.json) · [协议 v2 schema](../../plugin-host/protocol/v2/plugin-manifest.schema.json) · [MCP 注册](../../overlay/files/apps/server/src/mcp/XtworkPluginMcp.ts)
- 视图由 `PluginViewFrame` 在不透明源 `sandbox="allow-scripts allow-forms"` iframe 中通过 `xtwork:plugin-view` `postMessage` 转发调用；`/api/xtwork/plugins/*` 与 `/api/xtwork/plugins/events` SSE（保留兼容路由 `/api/xtwork/todo`）校验 Bearer 与作用域，写入额外要求 `desktop-bootstrap` 主体。 [PluginViewFrame](../../overlay/files/apps/web/src/components/plugins/PluginViewFrame.tsx) · [插件 HTTP 服务](../../overlay/files/apps/server/src/mcp/XtworkPluginService.ts) · [插件设置页](../../overlay/files/apps/web/src/components/settings/XtworkPluginsSettings.tsx)
- **Confirmed** · 同一 MCP 会话内重发同一创建请求会返回已有待办或日程；Obsidian 写入受 `confirm: true`、`os.OpenRoot` 与 `expectedSha256` 乐观并发保护。`PD-01` 公开契约已冻结于 [plugin-contract-v2.md](../plugin-contract-v2.md)，macOS `.app` 实包 `xtwork-plugin-host serve` 冒烟与 UI 回归已验证；Windows 独立端到端验收仍待执行。 [v2 插件契约](../plugin-contract-v2.md) · [待办去重与边界](../plugin-tools.md#会话隔离去重与审批边界) · [插件通路验收](../plan/10-里程碑与验收.md#m2--插件通路)

## Migration Implications

Go 宿主已落地统一持久化布局：`<dataDir>/registry.json`（启用状态、已授予能力与 `folderPath`）、`<dataDir>/audit.jsonl`（1 MiB 压缩轮转）、`<dataDir>/installed/<id>/`（`.staging-*` 原子安装替换）与 `<dataDir>/<id>/storage.json` / `schedules.json`。公开契约冻结时需基于当前字段确认跨版本数据兼容策略。 [宿主注册表](../../plugin-host/registry.go) · [宿主存储](../../plugin-host/storage.go) · [规划存储](../plan/05-插件系统.md#9-存储实建)

## Related Decisions

- [ADR-003 · 内置插件与共享上下文](003-bundled-plugins.md)
- [ADR-005 · 独立搭建 v2](005-clean-v2-start.md)
- [ADR-011 · 基于 Mingle 渠道层的 IM 远程连接服务](011-mingle-im-bridge.md)
- [待决策事项](../../DECISIONS.md#pending-decisions)
- [决策索引](../../DECISIONS.md)
