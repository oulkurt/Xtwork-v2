---
name: plugin-creator
description: 为小瞳 Work 创建、修改和调试 api: 2 本地插件（功能插件与外观主题插件）。支持授权站点登录、配置模型渠道和跨插件认证服务。当用户说“帮我生成一个插件”“写一个侧边栏插件”“给小瞳做一个 XX 面板/工具插件”时使用。带界面的插件由宿主统一放入工具栏。
group: xiaotong
version: "1.1.0"
---

# 小瞳 Work 插件生成器（api: 2）

通过最小清晰目录生成可直接加载到小瞳 Work（`/settings/plugins` → 开启开发者功能 → 安装本地插件）的 `api: 2` 插件。

## 1. 先确定两项设计决策

向用户确认或基于需求直接建议（可逆选择直接落地并说明理由）：

1. **插件类型（`kind`）**：
   - `functional`：具备隔离 `worker.js`（数据存储、智能体工具、定时提醒、上下文引用）与可选交互视图 `ui/*.html`。
   - `appearance`：纯声明式主题色板（仅 `plugin.json` 的 `contributes.theme`，无需 `worker.js`）。
2. **打开方式（`defaultSurface`）**
   - 在 360px 宽度下可以顺畅使用的工具选 `right-panel`，与对话并排。
   - 需要宽画布的工具选 `modal`，使用大窗。
   - 宿主把每个启用插件的首个交互视图放进侧栏顶部工具栏，用户可以拖动或隐藏。旧的 `sidebar-top`、`sidebar-bottom`、`panel` 与 `sidebar` 共用同一入口。

## 2. 目录结构（功能插件）

目录名必须与 `plugin.json` 中的 `id` 完全一致（例如 `<workspace>/<id>/`）：

```text
my-plugin/
├── plugin.json
├── worker.js
└── ui/
    └── main.html
```

## 3. `plugin.json` 规范与硬约束

校验规则以 `plugin-host/protocol/v2/plugin-manifest.schema.json` 为准：

- `id`：`^[a-z][a-z0-9]*(-[a-z0-9]+)*$`，长度 `2..32`，与所在目录名一致。
- `api`：固定 `2`；`kind`：`"functional"` 或 `"appearance"`。
- `icon`：优先使用宿主内置 Lucide 图标键：`list-todo`、`calendar`、`book-open`、`inbox`、`sparkles`、`bar-chart`、`clock`、`folder`、`globe`、`terminal`、`puzzle`。
- `capabilities` 按需最小声明。本地能力包括 `storage`、`agent.tools`、`notify`、`schedule`、`fs.folder`、`context`。`usage.read` 为保留项，当前不依赖它查询用量。需要联网、外链、渠道或插件服务时，必须同时声明下表对应的 `permissions` 字段。
- `contributes.tools[]`：
  - 需要声明 `agent.tools` 能力；最多 16 个工具。
  - `description` **必须为纯英文 ASCII 文本**（不含中文或非 ASCII 字母，否则 manifest 校验报错）。
  - 只读查询标 `"readOnly": true`；破坏性或外部写入标 `"confirm": true`；需要对话内回执胶囊标 `"surface": "chip"`。
- `contributes.views[]`：
  - 最多 4 个视图；`entry` 必须匹配 `^ui/[^\\]+\.html$` 且文件真实存在。
  - 工具视图的 `placement` 填 `"sidebar"`。标题较长时提供 `shortTitle`，最多 4 个汉字或 8 个 ASCII 字符。
  - 可选 `defaultSurface`：`"right-panel"`（默认与对话并排停靠在右侧栏，适合边聊边查/边改的伴随工具，如待办、清单、速记、看板）或 `"modal"`（默认居中大弹窗，省略时默认为 `"modal"`）。所有已启用插件视图都支持通过右侧栏 `+` 菜单停靠，以及在右侧停靠与大弹窗之间一键互切。
- `contributes.contextKinds[]`：
  - 需要声明 `context` 能力；`kind` 必须等于 `id` 或以 `<id>-` 开头，不能与内置类型重名。

### 需要用户核对范围的权限

| 能力 | `permissions` 字段和示例 | 用途 |
| --- | --- | --- |
| `network.http` | `"httpOrigins": ["https://auth.example.com"]` | worker 请求 JSON |
| `openExternal` | `"externalOrigins": ["https://login.example.com"]` | 由视图点击打开授权页 |
| `channels.write` | `"channel": {"baseUrl":"https://models.example.com/v1","models":["chat-1"]}` | 视图调用时配置本插件的模型渠道 |
| `services.provide` | `"provides": [{"pluginId":"reports","method":"profile"}]` | 允许指定插件调用方法 |
| `services.call` | `"uses": [{"pluginId":"xtwork-provider","method":"profile"}]` | 调用指定插件的方法 |

两组源各限 1 到 8 个不重复的公网 HTTPS 源，使用小写 ASCII 域名，禁止通配符、端口、IP、凭据、路径和结尾斜杠。模型基址可另带路径，路径段只用英文字母、数字、连字符或下划线，模型列表含 1 到 32 个聊天模型 ID。服务双方各自声明 1 到 16 个对方插件 ID 和方法名的组合，方法名匹配 `^[a-z][a-zA-Z0-9_]{0,47}$`，禁止自调用。外链、渠道权限要求有视图。仅为真实需要的站点和对方插件申请授权，先向用户说明会发送哪些数据。安装后在设置中启用，能力或范围变化后重新确认。外观插件不支持这些权限。

### 右侧并排示例

```json
{
  "id": "focus-board",
  "name": "专注看板",
  "version": "1.0.0",
  "api": 2,
  "kind": "functional",
  "description": "每日目标与番茄钟工作台。",
  "icon": "sparkles",
  "worker": "worker.js",
  "capabilities": ["storage", "agent.tools"],
  "contributes": {
    "tools": [
      {
        "name": "list",
        "title": "查看目标",
        "description": "List focus board goals stored by this plugin.",
        "readOnly": true,
        "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false },
        "confirm": false
      }
    ],
    "views": [
      {
        "id": "board",
        "title": "专注看板",
        "shortTitle": "看板",
        "placement": "sidebar",
        "defaultSurface": "right-panel",
        "entry": "ui/board.html"
      }
    ]
  }
}
```

### 大窗示例

```json
{
  "id": "quick-scratch",
  "name": "随手记",
  "version": "1.0.0",
  "api": 2,
  "kind": "functional",
  "description": "轻量临时草稿与片段收纳。",
  "icon": "inbox",
  "worker": "worker.js",
  "capabilities": ["storage"],
  "contributes": {
    "views": [
      {
        "id": "scratch",
        "title": "随手记",
        "placement": "sidebar",
        "defaultSurface": "modal",
        "entry": "ui/scratch.html"
      }
    ]
  }
}
```

## 4. `worker.js` 沙箱约定

- 导出与清单严格一一对应：
  - 声明了 `contributes.tools` → 必须导出 `export const tools = { ... }`，键名与工具 `name` 一致。
  - 声明了 `contributes.views` → 必须导出 `export function onView(method, input) { ... }`。
  - 声明了 `schedule` 能力 → 必须导出 `export async function onSchedule(id, payload) { ... }`。
  - 声明了 `context` 能力 → 必须导出 `export async function onContext(method, input) { ... }`（处理 `search`、`resolve`、`suggest`）。
  - 声明 `services.provide` 时必须导出 `export async function onService(method, input, {callerId})`，其他插件不要导出该函数。
- 沙箱协议只开放获准的宿主 API。禁止直接使用 `fetch`、socket、Node 文件系统、外部 npm 包或原生桌面对象。文件只能通过授权的 `xtwork.folder` 操作。插件 `xtwork.storage` 是明文文件，避免写入任何密钥或会话。

### 渠道登录和共享认证

完整示例见源码仓库的 `docs/examples/xtwork-provider/` 和 `docs/plugin-api-v2.md`。示例域名必须换成供应商的实际站点。没有服务端约定时先明确登录、轮询、换密钥的请求和响应字段，不要虚构认证成功。

1. 在 `onView` 中用 `xtwork.http.request({url, method: "POST", body: {}})` 创建登录请求。只把授权页地址传给视图，登录请求 ID 和会话令牌仅留在 worker 内存中。外链消息见下一节。
2. 每次 `onView` 只做一轮长轮询，例如等待 20 秒，收到 202 后由视图发起下一次调用，限制次数。请求对象最多 64 KiB，响应体最多 128 KiB，超时 25 秒。只接受 GET、POST、可选的 `bearer` 和 POST 的 JSON `body`，返回 `{status, body}`。检查状态码，禁止自定义请求头、URL 凭据、重定向及私网地址。
3. 用户确认保存后调用下方函数，同时需要 `network.http`、`channels.write`、`schedule`、`notify`。换密钥端点返回 `{apiKey, expiresAt?}`，到期时间使用未来的 ISO 8601 字符串。宿主直接写系统凭据库，worker 仅收到渠道 ID 和可选到期时间。不要将响应原文放进日志、通知、工具结果或视图。

```js
async function configure(session) {
  const result = await xtwork.channels.exchange({
    url: "https://auth.example.com/exchange", method: "POST", body: {}, bearer: session
  })
  if (result.expiresAt) {
    const at = new Date(Math.max(Date.now(), Date.parse(result.expiresAt) - 86400000)).toISOString()
    await xtwork.schedule.set("renew", { at, payload: { expiresAt: result.expiresAt } })
  } else {
    await xtwork.schedule.cancel("renew")
  }
  return result
}

export async function onSchedule(id, payload) {
  if (id === "renew") await xtwork.notify({ title: "请更新模型渠道密钥", body: payload.expiresAt })
  return null
}
```

已持有密钥时可用 `xtwork.channels.upsert({apiKey})`。两个写入方法只允许在视图调用期间使用。首次创建并启用 `plugin-<插件 ID>` 的 OpenAI Chat Completions 渠道，后续只轮换同一地址的密钥。不能读取密钥、操作其他渠道或覆盖用户手动换过的密钥。停用或卸载插件后，渠道仍由用户管理。

消费方用 `await xtwork.services.call("xtwork-provider", "profile", {})`。提供方核对宿主传入的 `callerId` 和方法，校验输入，使用自己的会话代办请求，只返回登录状态等允许共享的字段。禁止返回令牌、开放任意 URL 转发或继续调用第三个插件。参数对象所在的整组参数和结果各限 32 KiB。处理对方忙、停用和需要重新登录的情况。默认空闲五分钟后 worker 可能被回收，内存会话也会丢失。

## 5. `ui/*.html` 视图沙箱与主题同步约定

插件界面运行在不透明源 `iframe` 中，强制执行严格 CSP：
`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'`。

因此 HTML 文件必须单文件自包含（内联 `<style>`、内联 `<script>`、内联 SVG 图标，不引用任何外链资源），并接入 `xtwork:plugin-view` 消息桥同步浅色/深色主题与调用 worker：

```html
<!doctype html>
<html lang="zh-Hans">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<style>
  :root {
    color-scheme: light dark;
    --bg: #ffffff; --ink: #1f2328; --muted: #656d76;
    --line: rgba(31, 35, 40, 0.12); --accent: #3b82f6; --accent-fg: #ffffff;
    background: var(--bg); color: var(--ink); font: 13px/1.5 system-ui, sans-serif;
  }
  :root[data-theme="dark"] {
    --bg: #1c1d20; --ink: #eceef2; --muted: #9aa0aa;
    --line: rgba(255, 255, 255, 0.12); --accent: #82b1ff; --accent-fg: #0b1324;
  }
</style>
<body>
  <main id="app"></main>
  <script>
    const CHANNEL = "xtwork:plugin-view";
    let seq = 0;
    const pending = new Map();
    function applyHostTokens(theme, tokens) {
      if (theme === "dark" || theme === "light") {
        document.documentElement.dataset.theme = theme;
        document.documentElement.style.colorScheme = theme;
      }
      if (!tokens || typeof tokens !== "object") return;
      const root = document.documentElement.style;
      const ok = (v) => typeof v === "string" && v && !/gradient\(|url\(/i.test(v);
      const bg = ok(tokens.card) ? tokens.card : ok(tokens.background) ? tokens.background : "";
      if (bg) root.setProperty("--bg", bg);
      if (ok(tokens.foreground)) root.setProperty("--ink", tokens.foreground);
      if (ok(tokens.mutedForeground)) root.setProperty("--muted", tokens.mutedForeground);
      if (ok(tokens.border)) root.setProperty("--line", tokens.border);
      if (ok(tokens.primary)) root.setProperty("--accent", tokens.primary);
      if (ok(tokens.primaryForeground)) root.setProperty("--accent-fg", tokens.primaryForeground);
    }
    function call(method, input = {}) {
      const id = ++seq;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        parent.postMessage({ channel: CHANNEL, id, type: "call", method, input }, "*");
      });
    }
    window.addEventListener("message", (event) => {
      const data = event.data;
      if (event.source !== parent || data?.channel !== CHANNEL) return;
      if (data.theme || data.tokens) applyHostTokens(data.theme, data.tokens);
      const req = pending.get(data.id);
      if (!req) return;
      pending.delete(data.id);
      if (data.error) req.reject(new Error(typeof data.error === "string" ? data.error : data.error.message));
      else req.resolve(data.value);
    });
    parent.postMessage({ channel: CHANNEL, id: ++seq, type: "hello" }, "*");
  </script>
</body>
</html>
```

申请外链时，先准备好授权页 URL，再在用户点击处理函数内发送 `parent.postMessage({ channel: CHANNEL, id: ++seq, type: "openExternal", url }, "*")`。使用上面的请求 ID 和 `pending` 机制处理 `value.opened` 与 `error`。用户每次都要在桌面确认，只接受已批准的 HTTPS 源。取消后不自动重试。禁止用链接、弹窗或改变 iframe 地址绕过宿主。视图桥只识别 `hello`、`call`、`openExternal`、`pickFolder`、`insertContext`、`assignTask`、`openCalendar`、`listLeaderTasks`、`shortcut`、`escape`。内置功能的专用消息仍受身份和场景限制。

若插件声明了 `context` 能力与 `contextKinds`，可在视图内向宿主发送 `insertContext` 消息，将当前条目以结构化上下文标签一键引用到左侧对话输入框（无需跨沙盒拖拽）：

```js
parent.postMessage(
  { channel: CHANNEL, id: ++seq, type: "insertContext", kind: "focus-board-item", itemId: item.id, label: item.title },
  "*",
);
```

支持右侧并排停靠的视图应确保在 `360px` 最小侧栏宽度下无横向溢出，并在收到 `{ type: "notify" }` 刷新事件时避免打断用户正在进行的表单输入。

## 6. 生成后的交付与验收

1. 核对目录名与 `plugin.json` 的 `id` 一致、所有 `tools[].description` 均为纯英文 ASCII、`views[].entry` 路径存在、导出符号与能力声明匹配。
2. 告诉用户插件目录、工具栏名称和默认打开方式。
3. 引导用户在「设置 → 通用」开启「显示开发者功能」，进入「设置 → 插件 → 本地开发插件」点击「安装本地插件」选中该目录完成安装与授权。
4. 对涉及授权的插件，核对拒绝与取消路径、权限范围变更后重新授权、令牌过期和重新登录。确认视图、插件存储、计划任务与日志没有明文密钥。
