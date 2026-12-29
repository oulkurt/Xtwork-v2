# 小瞳 Work 插件 API 2 的联网、登录与模型渠道

开发渠道插件时，从 [xtwork-provider 示例](examples/xtwork-provider/plugin.json) 开始。它演示了企微授权页扫码、长轮询、换取密钥、写入模型渠道、到期提醒和给另一个插件提供登录状态。示例在文档目录下，不随应用安装。三个 `example.com` 地址都是占位符，需要替换成自己的认证服务、授权页和模型接口。客户端不持有企微应用的服务端密钥。

## 能力和授权范围

仅 `api: 2` 的 `functional` 插件可申请下表权限。把能力名放入 `capabilities`，对应范围放入 `permissions`，两者必须成对出现。清单中没有用到的字段直接省略。[JSON Schema](../plugin-host/protocol/v2/plugin-manifest.schema.json) 规定结构，[清单校验器](../plugin-host/internal/plugins/manifest.go) 还会检查字段关系、保留域名和自调用。

| 能力 | 对应范围 | 允许的操作 |
| --- | --- | --- |
| `network.http` | `httpOrigins` | worker 调用 `xtwork.http.request`，向指定站点收发 JSON |
| `openExternal` | `externalOrigins` | 交互视图申请打开系统浏览器，每次由用户确认 |
| `channels.write` | `channel` | 在 `onView` 中创建自己的渠道或轮换其密钥 |
| `services.provide` | `provides` | 用 `onService` 响应指定插件、指定方法 |
| `services.call` | `uses` | 用 `xtwork.services.call` 调用指定插件、指定方法 |

```json
{
  "capabilities": ["network.http", "openExternal", "channels.write", "services.provide", "schedule", "notify"],
  "permissions": {
    "httpOrigins": ["https://auth.example.com"],
    "externalOrigins": ["https://login.example.com"],
    "channel": { "baseUrl": "https://models.example.com/v1", "models": ["chat-1"] },
    "provides": [{ "pluginId": "reports", "method": "profile" }]
  }
}
```

- 两组站点分别允许 1 到 8 个不重复的 HTTPS 源。只写小写 ASCII 域名，不带通配符、端口、路径、结尾斜杠、账号或 IP。子域名要单列。禁止本机、内网保留后缀。批准一个源意味着同意访问该站点下的不同路径。
- `channel` 只能指定一个 HTTPS 基址和 1 到 32 个模型 ID。基址可带 `/v1` 一类的路径，路径段仅用英文、数字、连字符或下划线。禁止查询参数和片段。选择可供智能体使用的聊天模型。
- `provides` 和 `uses` 各允许 1 到 16 对不重复的 `{pluginId, method}`。方法名匹配 `^[a-z][a-zA-Z0-9_]{0,47}$`。禁止指向自身。
- `openExternal` 与 `channels.write` 均要求清单含视图。传统能力 `storage`、`agent.tools`、`schedule`、`notify`、`fs.folder`、`context` 保持原有约束。`usage.read` 保留在清单中，当前宿主不提供可用的用量查询。外观插件无 worker，API 1 清单不增加能力。

### 用户在哪里授权

在「设置 → 通用」打开开发者功能，进入「设置 → 插件」安装插件目录，再启用。授权框列出可收发数据的网站、可打开的网站、模型地址和模型、共享服务的双方和方法。只有信任这些接收方时才确认。即使插件来自内置目录，这五项也不会自动授权。绑定文件夹只授予所选目录。

安装和启用是两个步骤。宿主在 `plugins.list` 快照中提供 `permissions` 和 `permissionKey`。启用遇到 `capabilities_changed` 时，设置页展示该次响应中的 `details.pendingCapabilities` 和 `details.permissions`。确认时把同一份 `details.permissionKey` 连同 `approveCapabilities: true` 传回 `plugins.setEnabled`。该值绑定插件 ID、能力列表与范围，用来识别过时的确认，不能替代桌面身份校验。安装时直接传批准标记不能授予新权限。重载和启动时若范围或能力列表变化，旧的范围授权失效，插件停用并等待重新确认。单纯停用会结束 worker，保留已批准的范围。

## 登录流程

配套代码见 [worker.js](examples/xtwork-provider/worker.js) 和 [login.html](examples/xtwork-provider/ui/login.html)。以下端点是示例后端的约定，可按供应商适配。

1. 点击「准备登录」。worker 向认证站点 `POST /attempt`，取得 `{attemptId, authorizationUrl}`。只把授权页地址交给视图。服务端需要把扫码回调和一次性的登录请求绑定，并校验状态与有效期。
2. 点击「打开授权页」。视图在点击处理函数内发出下方消息。用户在桌面确认框中确认站点，再进入系统浏览器扫码。返回 `{opened: true}` 只说明打开成功，认证结果由服务端判定。
3. 视图按次调用 `onView("poll")`。每次 worker 向 `POST /poll` 提交 `{attemptId, waitSeconds: 20}`。收到 HTTP 202 再请求下一次，示例最多六次。HTTP 200 的 `sessionToken` 只留在 worker 内存中。视图只收到就绪标志。
4. 用户点击「保存模型渠道」后，worker 调用 `xtwork.channels.exchange({url, method: "POST", bearer: session, body: {}})`。认证站点的 `/exchange` 返回 2xx JSON 对象 `{apiKey, expiresAt?}`。宿主将密钥直接写入系统凭据库，只向 worker 返回 `{channelId, expiresAt?}`。
5. 有到期时间时，用 `xtwork.schedule.set("renew", {at, payload: {expiresAt}})` 覆盖上一次提醒，提前一天触发。剩余不足一天时尽快触发。没有到期时间时取消旧提醒。`onSchedule` 使用 `xtwork.notify`。提醒依赖应用运行且插件启用，不会自动续期或停用渠道。用户可以重新登录轮换密钥。

### 视图和外部链接

```js
parent.postMessage({
  channel: "xtwork:plugin-view",
  id: 7,
  type: "openExternal",
  url: authorizationUrl
}, "*")
```

接收时检查 `event.source === parent`、通道和请求 ID，读取 `data.value.opened` 或 `data.error`。取消会返回未打开。先完成异步准备，再让用户点击，避免在等待网络时丢失用户激活。允许授权页需要的查询参数和片段，网址不得包含账号密码，长度上限 4096。只把短期状态放入 URL，不要把令牌或密钥放进去。浏览器打开之后的网页跳转由浏览器和授权站点控制。

[视图桥](../overlay/files/apps/web/src/components/plugins/PluginViewFrame.tsx) 从所属 iframe 确定插件身份，复核不透明来源、用户激活、当前启用状态、视图、已授权限和精确源。消息自带的插件 ID 无效。[桌面壳](../shell/plugin_external.go) 独立检查 HTTPS 和目标源，只展示插件 ID 和站点，默认取消。桌面桥缺失时拒绝请求。

视图使用不透明源的沙箱 iframe。宿主同时在响应头和内嵌 HTML 开头设置 CSP，默认禁止资源加载，只允许内联脚本、内联样式和 data 图片，禁用表单提交和 base URL。协议不提供视图直连网络、原生对象、任意文件和通用 RPC。视图消息仅识别 `hello`、`call`、`openExternal`、`pickFolder`、`insertContext`、`assignTask`、`openCalendar`、`listLeaderTasks`、`shortcut`、`escape`。各消息仍受各自权限和场景限制，例如任务状态查询仅供内置待办使用。

## Worker 请求和密钥边界

`xtwork.http.request({url, method?, body?, bearer?})` 返回 `{status, body}`。仅接受 GET 和 POST，默认 GET，只有 POST 可带 JSON 请求体。响应为空时 `body` 为 `null`。正常 JSON 的 4xx 和 5xx 也会返回状态，调用方需检查。认证信息使用可选的 `bearer` 字段，不接受任意请求头、Cookie、代理设置、URL 凭据、凭据类查询参数或片段。请求对象最多 64 KiB，响应体最多 128 KiB，网址最多 4096 字符，令牌和密钥限 1 到 8192 个可见 ASCII 字符。

宿主发起 HTTPS 请求时校验证书，连接阶段检查所有 DNS 结果，拒绝混入回环、私网、链路本地等非公网地址的解析结果，只连接已检查的地址，不跟随重定向。每次请求最多 25 秒。声明网络、渠道写入或服务调用的视图每次执行预算为 30 秒，普通视图仍为 10 秒。请把多轮长轮询拆成多次视图调用。

- 优先用 `channels.exchange`，它同时要求 `network.http` 和 `channels.write`。传入的参数与 `http.request` 相同。可选的 `expiresAt` 应为含时区的未来 ISO 8601 时间，例如 `2030-01-01T00:00:00Z`。宿主拒绝无效或已过期的时间，成功后返回 UTC 时间。
- 如果 worker 已经持有密钥，`xtwork.channels.upsert({apiKey})` 可直接写入。两个方法均只接受视图调用，拒绝工具、定时任务、上下文和跨插件服务直接写渠道。授权在启用插件时完成。示例额外提供保存按钮，应用不会为每次轮换再弹一次确认。
- 首次写入创建并启用 `plugin-<插件 ID>`，使用自定义 OpenAI Chat Completions 协议。后续只轮换原地址的密钥，保留用户改过的名称、模型和启停状态。拒绝同名手建渠道、其他插件渠道和地址变更。用户手动更换密钥后，插件失去该渠道的写权限。要换地址，需由用户处理已有渠道。
- [ChannelManager](../runtime/channelManager.ts) 串行更新元数据、系统 SecretStore 和[本机网关](../runtime/gateway.ts)。Windows 桌面运行时通过 DPAPI 保护 `channels/dpapi-secrets.json`，命名空间为 `app.xtwork.model-channels`。`channels.json` 保存渠道归属和凭据引用。插件没有枚举、读取、删除渠道或取得网关令牌的接口。禁用或卸载插件会让其服务不可用，已保存的渠道继续由用户在「设置 → 模型渠道」管理。
- `exchange` 的安全保证针对这次交换的响应。普通 `http.request` 的响应对获准的插件可见。不要把长期密钥、会话或完整响应写入插件明文 `storage`、计划任务、日志、视图、工具和共享服务。对不受信任的插件不要授予认证站点或敏感文件夹权限。

## 跨插件使用认证

消费方 `reports` 在自己的清单中声明以下字段，还需正常提供自己的 worker 和入口。

```json
{
  "capabilities": ["services.call"],
  "permissions": {
    "uses": [{ "pluginId": "xtwork-provider", "method": "profile" }]
  }
}
```

```js
export async function onView() {
  return xtwork.services.call("xtwork-provider", "profile", {})
}
```

提供方在 `provides` 中列出 `reports` 和 `profile`，实现 `export async function onService(method, input, {callerId})`。宿主核对双方的启用状态、能力和精确方法，填入真实调用方 ID。提供方应使用自己的会话代办具体操作，校验输入并只返回允许共享的字段。示例调用 `GET /me` 后仅共享登录状态和显示名。不要接受任意网址或转发令牌。服务返回的是显式共享的数据，宿主无法判断任意业务字段是否敏感。

调用参数须为 JSON 对象，整组调用参数和返回结果各限 32 KiB。服务仅支持一跳，不能在服务内部继续调用其他插件。提供方忙时立即返回 `request_cancelled`，避免两个插件互相等待。缺失或停用返回 `plugin_not_enabled`，未获授权返回 `capability_denied`。提供方异常详情不会透传给消费方。双方的存储、全局变量和权限保持独立。worker 默认空闲五分钟后可被回收，重载、停用和重启也会清空示例会话。此时 `profile` 返回 `{signedIn: false}`，用户需要重新扫码，已保存的模型密钥仍可使用。

## 宿主实现与验证

桌面写请求沿用 Bearer、操作权限及 `desktop-bootstrap` 身份检查。Go 宿主管理按插件隔离的 moejs worker，使用[进程间协议](../plugin-host/protocol/v1/messages.schema.json) 的 `plugin.load` 传递已批准的能力，以 `plugin.invoke` 的 `service` 类型分派服务。worker 没有原生 `fetch`、socket、Node 模块和系统环境访问。每次请求由 [Go 宿主](../plugin-host/scoped.go) 校验信封中的 `meta.requestId` 是否匹配当前调用，再按调用类型和插件清单检查权限，服务调用在插件生命周期锁内复核对方状态。

Go 宿主只通过标准输入输出与 [Node 宿主](../overlay/files/apps/server/src/mcp/XtworkPluginHost.ts) 通信。私有 JSONL 请求含 `brokerId`、`operation`、`pluginId`、`input` 和宿主填入的 `origins` 或 `channel`，响应含同一编号及 `result` 或 `failure`。[请求处理器](../runtime/pluginBroker.ts) 只接受 `http.request`、`channels.exchange`、`channels.upsert`。消息不会进入插件事件流，也没有新增通用网络或渠道写入 HTTP 路由。网络、渠道和服务审计只记录操作标识、时间与结果，不记录参数或响应。失败使用固定错误码，输入错误为 `schema_invalid`，超额为 `quota_exceeded`，超时可能返回 `request_cancelled` 或 `plugin_timeout`，网络或安全存储失败返回 `internal_error`。

在仓库根目录运行 `node --test runtime/pluginBroker.test.ts`。该用例构建真实插件宿主，模拟 HTTPS 响应，使用内存凭据库，验证登录、网关模型请求、跨插件服务、通知及本机持久化内容。上线前应在目标系统上用实际后端核对扫码回调、系统凭据库和通知权限。
