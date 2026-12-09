---
name: plugin-creator
description: 为小瞳 Work 创建、修改和调试 api: 2 本地插件（功能插件与外观主题插件）。当用户说“帮我生成一个插件”“写一个侧边栏插件”“给小瞳做一个 XX 面板/工具插件”时使用。生成功能插件视图时必须根据使用频次与信息层级评估边栏顶部（sidebar-top）与边栏底部（sidebar-bottom）两种展示形态。
group: xiaotong
version: "1.0.0"
---

# 小瞳 Work 插件生成器（api: 2）

通过最小清晰目录生成可直接加载到小瞳 Work（`/settings/plugins` → 开启开发者功能 → 安装本地插件）的 `api: 2` 插件。

## 1. 先确定两项设计决策

向用户确认或基于需求直接建议（可逆选择直接落地并说明理由）：

1. **插件类型（`kind`）**：
   - `functional`：具备隔离 `worker.js`（数据存储、智能体工具、定时提醒、上下文引用）与可选交互视图 `ui/*.html`。
   - `appearance`：纯声明式主题色板（仅 `plugin.json` 的 `contributes.theme`，无需 `worker.js`）。
2. **侧边栏展示形态（`contributes.views[].placement`）**：
   每个带交互界面的功能插件必须明确决定其在左侧边栏的落位：

| `placement` 值 | 侧边栏展现形态 | 视觉呈现 | 适用场景 |
| --- | --- | --- | --- |
| `sidebar-top` | **边栏顶部导航行** | 左侧边栏顶部全宽行按钮（图标 + 完整标题），位于领航员与对话列表上方 | 高频核心工作区入口，用户每天多次打开并停留操作，如待办规划器、项目看板、每日收件箱、核心仪表盘 |
| `sidebar-bottom` | **边栏底部图标位** | 左侧边栏底部工具栏紧凑图标按钮（悬停提示标题），与设置、用量并排 | 辅助工具、低频查阅面板或轻量抽屉，如日程查阅、Obsidian 笔记库、快捷计算器、词典、剪贴板、统计工具 |

- 默认原则：主工作流中枢放 `sidebar-top`（保持顶部克制，避免堆叠过多行）；辅助/工具型面板放 `sidebar-bottom`。
- 旧值兼容：`panel` 等价于 `sidebar-bottom`，`sidebar` 等价于 `sidebar-top`；新生成插件一律显式写出 `sidebar-top` 或 `sidebar-bottom`。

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
- `capabilities`：按需最小声明，合法值仅限 `storage`、`agent.tools`、`notify`、`schedule`、`usage.read`、`fs.folder`、`context`。
- `contributes.tools[]`：
  - 需要声明 `agent.tools` 能力；最多 16 个工具。
  - `description` **必须为纯英文 ASCII 文本**（不含中文或非 ASCII 字母，否则 manifest 校验报错）。
  - 只读查询标 `"readOnly": true`；破坏性或外部写入标 `"confirm": true`；需要对话内回执胶囊标 `"surface": "chip"`。
- `contributes.views[]`：
  - 最多 4 个视图；`entry` 必须匹配 `^ui/[^\\]+\.html$` 且文件真实存在。
  - `placement` 明确填写 `"sidebar-top"` 或 `"sidebar-bottom"`。
  - 可选 `defaultSurface`：`"right-panel"`（默认与对话并排停靠在右侧栏，适合边聊边查/边改的伴随工具，如待办、清单、速记、看板）或 `"modal"`（默认居中大弹窗，省略时默认为 `"modal"`）。所有已启用插件视图都支持通过右侧栏 `+` 菜单停靠，以及在右侧停靠与大弹窗之间一键互切。
- `contributes.contextKinds[]`：
  - 需要声明 `context` 能力；`kind` 必须等于 `id` 或以 `<id>-` 开头，不能与内置类型重名。

### 边栏顶部插件清单示例（核心工作区）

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
        "placement": "sidebar-top",
        "defaultSurface": "right-panel",
        "entry": "ui/board.html"
      }
    ]
  }
}
```

### 边栏底部插件清单示例（辅助工具）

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
        "placement": "sidebar-bottom",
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
- 仅使用宿主提供的 `xtwork.storage`、`xtwork.schedule`、`xtwork.notify`、`xtwork.folder` API，不依赖网络、文件系统或外部 npm 包。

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
2. 告诉用户已生成的目录路径，以及为何选择了 `sidebar-top` 或 `sidebar-bottom`（并提示随时可通过修改 `plugin.json` 的 `placement` 并在插件页点击「重载」切换位置）。
3. 引导用户在「设置 → 通用」开启「显示开发者功能」，进入「设置 → 插件 → 本地开发插件」点击「安装本地插件」选中该目录完成安装与授权。
