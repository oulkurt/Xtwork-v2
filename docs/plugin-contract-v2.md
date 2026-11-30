# v2 插件契约（PD-01 冻结版）

- **状态**：已冻结（`PD-01`）
- **关联决策**：[DECISIONS.md](../DECISIONS.md) · [ADR-007](decisions/007-plugin-contract.md)
- **前置参考**：[v2 插件运行模型](plugin-v2.md) · [M3 工具授权、执行与回执](plugin-tools.md)

本文档冻结小瞳 Work v2 插件系统的公开契约、权限边界、IPC / HTTP / 视图桥接协议、存储布局与升级兼容规则。所有外部与内置 `api: 2` 插件均须遵守以下约束。

---

## 1. 清单契约（`plugin.json`）

清单 Schema 定义于 [plugin-manifest.schema.json](../plugin-host/protocol/v2/plugin-manifest.schema.json)，根节点须为 JSON 对象且 `api` 固定为 `2`。

### 1.1 公共字段

| 字段 | 约束 | 说明 |
| --- | --- | --- |
| `id` | `^[a-z][a-z0-9]*(-[a-z0-9]+)*$`，长度 `2..32` | 全局唯一插件标识，连字符在暴露为工具名前缀时转换为下划线（`<id.replaceAll("-", "_")>__`），同时作为存储子目录名 |
| `name` | 非空字符串，长度 `1..40` | 用户可见插件名称 |
| `version` | SemVer 2.0 字符串 | 插件版本；仅安装/升级校验，不改变运行时存储路径 |
| `api` | 字面量 `2` | 契约主版本，不兼容变更须升级主版本号 |
| `kind` | `"functional"` \| `"appearance"` | 插件类型二选一（`oneOf`） |
| `description` | 必填字符串，长度 `<= 200` | 插件简介 |
| `icon` | 必填，`^[a-z0-9-]+$` | 图标标识符 |

### 1.2 功能插件（`kind: "functional"`）

必须包含 `worker`（运行入口定义）、`capabilities`（权限声明列表）与 `contributes`（可为空对象 `{}`）：

- **`capabilities` 合法集合**：
  - `storage`：读写插件私有隔离存储 `<dataDir>/<id>/storage.json`
  - `agent.tools`：向模型与执行器暴露 `contributes.tools` 声明的插件工具
  - `notify`：通过异步通知通道向桌面宿主发送状态通知
  - `schedule`：登记与补跑定时任务（存储于 `<dataDir>/<id>/schedules.json`，支持 7 天补跑窗口）
  - `usage.read`：读取受限的用量摘要
  - `fs.folder`：在用户显式绑定的本地文件夹内读写文件（宿主侧以 `os.OpenRoot` 强制目录边界隔离）
  - `context`：提供对话上下文检索、解析与推荐接口（`context.search` / `context.resolve` / `context.suggest`）
- **`contributes` 约束**：
  - `tools`：最多 `16` 个工具；每个工具可声明 `readOnly`、`confirm`（需要人工审批）、`surface: "chip"`（回执胶囊渲染）
  - `views`：最多 `4` 个视图；展示位置（`placement`）为 `"panel"`、`"sidebar"` 或 `"settings"`
  - `contextKinds`：最多 `8` 个上下文类型标识

### 1.3 外观主题插件（`kind: "appearance"`）

须包含 `contributes.theme`，其中包含 `id` 与 `tokens`（长度 `1..64` 的 CSS Design Token 映射）。

---

## 2. Go 插件宿主 JSON-RPC 协议

Go 插件宿主（`xtwork-plugin-host serve`）以行分隔 JSON-RPC 2.0 通信，冻结以下请求方法与异步事件：

### 2.1 请求方法

| 分组 | 方法 | 用途 |
| --- | --- | --- |
| 生命周期 | `plugins.list` | 返回已加载与已注册插件快照、启用状态及授权目录 |
| 生命周期 | `plugins.setEnabled` | 启用或停用指定插件，持久化至 `registry.json` |
| 生命周期 | `plugins.setFolder` | 为声明 `fs.folder` 的插件绑定本地文件夹根目录 |
| 生命周期 | `plugins.install` | 通过 `.staging-*` 原子目录交换安装或更新插件包 |
| 生命周期 | `plugins.reload` | 热重载已安装插件清单与 Worker 进程 |
| 生命周期 | `plugins.uninstall` | 卸载非内置用户插件并更新注册表 |
| 审计 | `plugins.audit` | 读取 `audit.jsonl` 结构化工具/权限审计记录 |
| 工具 | `tools.list` | 列出当前已启用插件暴露的全部代理工具定义 |
| 工具 | `tools.invoke` | 在宿主策略校验下执行指定插件工具并返回结果 |
| 视图 | `views.call` | 将插件视图 iframe 的 RPC 调用转发给对应插件 Worker |
| 视图 | `views.asset` | 安全读取插件包内静态视图资源 |
| 上下文 | `context.search` | 按关键词检索支持 `context` 能力的插件条目 |
| 上下文 | `context.resolve` | 将选中上下文引用解析为可注入提示词的结构化载荷 |
| 上下文 | `context.suggest` | 基于当前上下文输入返回插件推荐候选 |

### 2.2 异步通知事件

- `server.notify`：插件主动发出的用户通知事件
- `server.viewsNotify`：视图状态变更通知（经服务层 SSE 广播至前端刷新视图）
- `server.snapshotChanged`：插件列表或启用状态快照变更通知

---

## 3. 服务层 HTTP / SSE 契约

桌面与 Web 服务通过 `XtworkPluginService` 暴露 `/api/xtwork/plugins*` 路由（及历史 `/api/xtwork/todo` 兼容路由），所有状态变更操作均与 Go 宿主同步：

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/xtwork/plugins` | 获取插件列表与当前启用/目录状态 |
| `POST /api/xtwork/plugins/:id/enable` | 切换插件启用状态 |
| `POST /api/xtwork/plugins/:id/folder` | 绑定 `fs.folder` 插件授权目录 |
| `POST /api/xtwork/plugins/install` | 安装本地插件包 |
| `POST /api/xtwork/plugins/:id/reload` | 重新加载插件 |
| `DELETE /api/xtwork/plugins/:id` | 卸载用户插件 |
| `GET /api/xtwork/plugins/audit` | 查询审计日志 |
| `GET /api/xtwork/plugins/approvals` | 查询当前待人工审批的插件写操作列表 |
| `POST /api/xtwork/plugins/approvals/:id/decide` | 提交审批决定（批准或拒绝） |
| `POST /api/xtwork/plugins/:id/view-call` | 代理视图 `call` 请求至 Go 宿主 `views.call` |
| `GET /api/xtwork/plugins/:id/view/:viewId` | 提供插件视图 HTML 资源 |
| `GET /api/xtwork/plugins/context/search` | 转发 `context.search` |
| `POST /api/xtwork/plugins/context/resolve` | 转发 `context.resolve` |
| `POST /api/xtwork/plugins/context/suggest` | 转发 `context.suggest` |
| `GET /api/xtwork/plugins/events` | SSE 事件流（25 秒心跳），推送 `plugin.notify`、`plugin.viewsNotify`、`plugin.snapshotChanged` 与 `plugin.approvalChanged` |
| `GET/POST/PATCH/DELETE /api/xtwork/todo` | 历史待办兼容路由 |

---

## 4. 沙箱视图桥接（`xtwork:plugin-view`）

插件 UI 运行在受限的沙箱 `<iframe>` 中，由前端宿主组件 `PluginViewFrame` 统一托管。

### 4.1 内容安全策略与主题同步

- 每个视图页面须满足最小 CSP 约束：`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'`。
- 宿主在挂载 `<iframe>` 前通过 `withInitialHostTheme` 向文档首屏注入当前 `data-theme`（`"light"` / `"dark"`）及宿主 CSS Design Tokens，并在运行期切换主题时通过 `applyHostTokens` 与 `postMessage` 同步，避免首屏闪烁与对比度瞬时失真。

### 4.2 `postMessage` 消息契约

通道标识统一为 `xtwork:plugin-view`：

| 方向 | 消息类型 / 载荷 | 说明 |
| --- | --- | --- |
| 视图 -> 宿主 | `hello` | 视图初始化握手；宿主返回 `{ theme, tokens, value: { pluginId, viewId, theme, tokens } }` |
| 视图 -> 宿主 | `call` | 携带 `method` 与 `input`，经 `POST /api/xtwork/plugins/:id/view-call` 转发至 `views.call` |
| 视图 -> 宿主 | `pickFolder` | 唤起桌面端原生目录选择器并返回选定路径以完成 `fs.folder` 授权 |
| 宿主 -> 视图 | `{ theme, tokens }` | 宿主主题或 Design Token 变更时主动向视图推送最新主题样式 |
| 宿主 -> 视图 | `notify`（`{ type: "notify" }`） | 由宿主监听 `xtwork:plugin-views-notify` / SSE `plugin.viewsNotify` 后通知视图刷新 |

---

## 5. 安全边界、人工审批与路径隔离

1. **工具命名隔离**：所有插件工具必须按 `strings.ReplaceAll(id, "-", "_") + "__" + tool.Name` 规则加注插件前缀（标识中的 `-` 替换为 `_`），禁止跨插件覆盖或劫持内置工具名。
2. **高风险写操作门禁**：标记 `confirm: true` 的工具（如笔记写入 `obsidian__write`）默认进入人工审批队列，在用户未显式批准前不得直接落盘。
3. **文件根目录隔离（`fs.folder`）**：Go 宿主使用 `os.OpenRoot` 打开用户授权目录，从内核句柄层拒绝 `..` 路径逃逸与越界符号链接。
4. **乐观并发校验**：`obsidian__write` 支持并校验 `expectedSha256`；当目标文件摘要与读取快照不一致时拒绝覆盖并返回冲突错误。
5. **全量审计追踪**：所有插件工具调用与关键生命周期变更以 JSON Lines 追加写入 `<dataDir>/audit.jsonl`，单文件达 `1 MiB` 自动轮转保留。

---

## 6. 存储布局与升级兼容规则

### 6.1 运行时目录布局

在宿主数据目录 `<dataDir>` 下遵循以下固定结构：

- `<dataDir>/registry.json`：插件启用状态、授权文件夹路径与安装来源元数据
- `<dataDir>/audit.jsonl`：1 MiB 轮转审计日志
- `<dataDir>/installed/<id>/`：用户安装插件解包目录（通过同级 `.staging-*` 临时目录验证后原子替换）
- `<dataDir>/<id>/storage.json`：功能插件持久化键值/文档存储
- `<dataDir>/<id>/schedules.json`：插件定时任务状态与 7 天补跑水位线

### 6.2 兼容与演进边界

- **向后兼容演进（保持 `api: 2`）**：新增可选清单字段、新增 `capabilities` 枚举值、新增只读查询字段与非破坏性 RPC 参数扩展。
- **破坏性变更（须升级至 `api: 3`）**：变更 `plugin.json` 必填字段语义、删除或重命名已冻结 JSON-RPC 方法/HTTP 路由、改变 `xtwork:plugin-view` 握手或 `call` 载荷结构、更改 `<dataDir>` 既有存储文件解析格式。

---

## 7. 内置参考插件清单

以下三款随桌面端发行的内置插件作为 `api: 2` 契约参考实现并随端到端门禁持续验证：

| 插件 ID | 核心能力 | 内置工具 |
| --- | --- | --- |
| `todo` | `storage`、`agent.tools`、`schedule`、`notify`、`context` | `todo__create`、`todo__list`、`todo__update`、`todo__complete`、`todo__delete` |
| `calendar` | `storage`、`agent.tools`、`schedule`、`notify`、`context` | `calendar__create`、`calendar__list`、`calendar__update`、`calendar__delete` |
| `obsidian` | `storage`、`agent.tools`、`fs.folder`、`context` | `obsidian__search`、`obsidian__read`、`obsidian__write`（`confirm: true` + `expectedSha256`） |
