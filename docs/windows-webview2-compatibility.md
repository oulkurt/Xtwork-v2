# Windows WebView2 兼容策略与启动兜底方案

本文档说明小瞳 Work v2 在旧版 Windows WebView2 运行时（目标兼容至 Chromium 103，例如 `Chrome/103.0.5060.53` / `Edg/103.0.1264.37`）下的兼容性根因、前端构建与运行时兜底设计、启动失败页诊断增强，以及 Windows 安装器与桌面壳层的 WebView2 检测策略与验证边界。

## 1. 背景与根因

在未更新 Evergreen WebView2 运行时的 Windows 机器上（常见于未启用自动更新的 Windows 10/11 环境），系统内置的 WebView2 内核可能停留在 `Chromium 103`。新版前端与第三方依赖默认面向现代浏览器基线（Vite `baseline-widely-available`，即 Chromium 107+）与 ES2023+ / ES2024+ / WHATWG 新 API，导致应用在模块初始化阶段即抛出 `TypeError: _.toSorted is not a function` 并落入启动失败页。

全仓源码与打包产物审计识别出以下在 Chromium 103 缺失或不兼容的关键点：

| 类别 | 具体特性 / API | 最低原生支持版本 | 实际影响范围 |
| --- | --- | --- | --- |
| 构建语法目标 | Vite 默认 `baseline-widely-available` | Chrome 107+ | 未针对 Chrome 103 降级新语法 |
| ES2023 数组复制方法 | `Array.prototype.toSorted` / `toReversed` / `toSpliced` / `with` 及 `%TypedArray%` 同类方法 | Chrome 110+ | `settingsSearch.ts` 启动顶层执行直接崩溃；前端共 100+ 处调用，且 `officePreview.worker.ts` 等 Worker 亦有调用 |
| 核心网络与 URL API | `AbortSignal.any`、`URLSearchParams.prototype.size`、`URL.parse` / `URL.canParse`、`ReadableStream.prototype[Symbol.asyncIterator]` | Chrome 113–126 | 核心请求链路（Effect HttpClient / `fetch`）、URL 解析与 PDF 文本搜索无条件调用 |
| DOM 可见性检查 | `Element.prototype.checkVisibility` | Chrome 105+ | `ChatComposer.tsx` 快捷键触发控件时无条件调用 |
| PDF.js 主线程与 Worker | `Iterator` helpers、`Uint8Array.prototype.toHex`、`Map.prototype.getOrInsertComputed`、`Promise.withResolvers`、`Promise.try`、`URL.parse`、`ReadableStream.prototype[Symbol.asyncIterator]` | Chrome 119–140+ | 标准版 `pdfjs-dist` 6.4.299 在 Chromium 103/131 下打开 PDF 崩溃；缺少 `ReadableStream` 异步迭代时 PDF 搜索（`getTextContent()`）报 `not async iterable` |
| 主布局视口高度单位、容器查询与 `oklch()` 主题色 | `100dvh`、`100svh`、`100dvw`、`@[960px]` / `@max-[960px]`、`oklch(...)` | Chrome 105–111+ | Chromium 103 忽略视口动态高度、容器查询与 `oklch()` 颜色；`XtworkTeamView` 抽屉原依赖 `@[960px]` 导致遮罩挡住点击，默认主题写入 `oklch(1 0 0)` 导致抽屉背景透明 |
| 启动失败页样式 | `:has(> #boot-error)`、`color-mix(...)` | Chrome 105 / 111+ | Chromium 103 下失败页无法滚动，输入框与按钮边框不可见 |

## 2. 多层兼容性修复方案

### 2.1 前端构建目标与 PDF.js 兼容构建

- 在 `apps/web/vite.config.ts`（通过 `overlay/patches/107-win-webview2-es2023-compat.patch` 维护）显式配置 `build.target: ["chrome103", "edge103", "firefox104", "safari16"]`，确保主包与 Worker 语法降级至 Chromium 103 可解析范围。随仓子构建工具（`vault-editor`、`kubai-icons-kit`、`brand-assets-kit`）已锁定 `es2022`。
- `apps/web/src/components/files/pdfDocument.ts` 与 `PdfViewer.tsx` 统一使用 `pdfjs-dist/legacy/build/pdf.mjs`，并通过专用入口 `overlay/files/apps/web/src/components/files/pdf.worker.ts`（首行导入 `webCompatPolyfills` 后再导入 `pdfjs-dist/legacy/build/pdf.worker.min.mjs`，由 `pdfDocument.ts` 通过 `./pdf.worker.ts?worker&url` 加载）打包单份 PDF Worker，避免 Chromium 103 缺少 `Promise.withResolvers`、`ArrayBuffer.prototype.transferToFixedLength`、`Iterator`、`Uint8Array.prototype.toHex`、`Map.prototype.getOrInsertComputed` 导致 Worker 报错或渲染白页。

### 2.2 早期按需运行时 Polyfill（主线程 + 8 个文件预览 Worker）

在 `overlay/files/apps/web/src/lib/webCompatPolyfills.ts` 实现零依赖、非可枚举（`enumerable: false`）的运行时 polyfill，仅在宿主缺失对应原生能力时按需安装，不覆盖现代浏览器原生实现：

- **主入口最先加载**：`apps/web/src/bootstrap.ts` 首行静态导入 `./lib/webCompatPolyfills`，确保在 `bootError.ts` 与动态导入 `./main`（含 `settingsSearch.ts`）之前完成挂载。
- **文件预览 Worker 覆盖**：8 个模块 Worker（`pdf.worker.ts`、`officePreview.worker.ts`、`office/document.worker.ts`、`office/spreadsheet.worker.ts`、`office/presentation.worker.ts`、`binaryPreview.worker.ts`、`imageDecode.worker.ts`、`largeText.worker.ts`）均在首行导入 `webCompatPolyfills`。
- **用户态 Polyfill 边界说明**：
  - `AbortSignal.any` 通过模块级 `WeakMap<AbortSignal, AbortController>` 与独立顶层工厂创建的 `WeakRef` 监听器 + `FinalizationRegistry` 清理无消费者废弃信号在源信号上的监听器；同时在仅当 `AbortSignal.any` 被 polyfill 时，对活跃消费者（`dependentSignal.addEventListener("abort", ...)`、`dependentSignal.onabort`、`fetch` 请求头及响应体全消费周期（含 `Response.{text,arrayBuffer,json,blob,formData,bytes,clone}`、透传 BYOB 参数的 `ReadableStream.getReader()` 及消费完成后的映射释放）、`Request` / `Request.clone()` / 派生 `Request.signal`，以及 `EventTarget.prototype.addEventListener(..., { signal })`）进行引用计数保活，并在中止、响应体结束、`once: true` 触发或手动移除时即时释放且清理辅助监听与引用表；参数转发通过 `Proxy`（`Reflect.get(target, prop, target)`）保留私有字段与原生 `Request` getter 的真实 `this`，兼容全局裸调用 `addEventListener`、`once` 监听器原生去重，且单次读取 `signal` 属性；受限于用户态 `EventTarget` 语义，无法绕过其他监听器主动调用 `stopImmediatePropagation()` 的场景。
  - `ReadableStream.prototype.values` 与 `ReadableStream.prototype[Symbol.asyncIterator]` 基于 `getReader()` 实现，支持 `preventCancel` 选项，在正常结束、抛错、`return()` 提前退出以及 Chromium 103 并发 `next()` + `return()` 场景下保证不抛未捕获异常并释放 reader 锁，确保 PDF.js `getTextContent()` 在 Chromium 103 下可正常提取搜索文本。
  - `Error.isError` 在用户态属于跨 Realm 近似实现（依赖 `instanceof Error` 与 `Object.prototype.toString` 标记，无法区分故意伪造 `Symbol.toStringTag` 的普通对象）。
  - `ArrayBuffer.prototype.transfer` / `transferToFixedLength` 在参数转换后重读当前字节长度，并在调整长度或可扩容缓冲区场景下先分配目标缓冲区再通过 `structuredClone(..., { transfer })` 分离源缓冲区，确保 `RangeError` 不会破坏原缓冲区数据，分离失败时抛出 `TypeError`。

### 2.3 CSS 降级、主题色兼容与启动失败页（`bootError.ts`、`index.html`、`index.css`、`themePalette.ts`、`XtworkTeamView.tsx`）

- **主布局视口高度兜底、主题 `oklch()` 降级与抽屉交互修复**：
  - 在 `apps/web/src/index.css` 增加 `@supports not (height: 100dvh)` 规则，为 `.h-dvh`、`.h-dvh!`、`.h-svh`、`.min-h-svh`、`.w-dvw` 等主布局类提供 `100vh` / `100vw` 回退；
  - 在 `apps/web/src/themePalette.ts`（通过 `107` 补丁）写入 `--app-theme-*` 与 context chip CSS 变量前检测 `CSS.supports("color", "oklch(0.5 0.1 180)")`，若内核不支持 `oklch()` 则自动经 `themeColorToHex` 转为 6/8 位十六进制颜色，避免默认主题下 `--background` 等变量失效导致抽屉与面板背景透明；
  - `overlay/files/apps/web/src/components/team/TeamSideDrawer.tsx`、`TeamChannelRail.tsx` 与 `XtworkTeamView.tsx` 复用已有 `ResizeObserver` 宽度状态控制抽屉遮罩、`<aside>` 绝对定位 / `z-30` 层级以及宽/窄屏频道栏切换（宽屏直接渲染 `w-60` 频道栏且不渲染快速切换条），不再依赖 Chromium 103 不支持的 `@[720px]` / `@max-[720px]` / `@[960px]` 容器查询。其余 Tailwind v4 生成的 `:has()`、容器查询与 `color-mix()` 在 Chromium 103 上按渐进增强降级，具体视觉细节仍需旧版 WebView2 实机复核。
- **启动失败页滚动与边框回退**：`showBootError` 在 `#boot-shell` 写入 `data-boot-error="true"`，`index.html` 默认以 `rgba(127, 127, 127, 0.28)` 定义 `--boot-error-line`，仅在 `@supports (color: color-mix(...))` 块内覆盖为 `color-mix(...)`；外链兜底容器限定为 `#boot-error-open-fallback:not([hidden])`，确保即使主 CSS 加载失败也仅在打开失败后展开并滚动至可视区域。
- **外链可靠打开与失败兜底**：桌面环境下点击下载或反馈外链时，通过 `Promise.resolve().then(() => bridge.openExternal(href))` 统一捕获同步与异步失败；若打开失败（返回 `false` 或抛错），直接在失败页展开可一键复制的完整下载地址区域（`#boot-error-open-fallback`）。
- **下载地址单一事实源**：`DOWNLOAD_URL` 由 `scripts/prepare.mjs` 从 `overlay/brand/brand.json` 注入为 `https://xiaotongwork.skykale.cn/index.html`，`ISSUE_URL` 指向 `https://github.com/oulkurt/Xtwork-v2-feedback/issues/new`。
- **场景区分的旧内核提示**：仅在桌面端（`surface === "desktop"`）且 Windows WebView2 低于 Chromium 110 时展示微软官方 Evergreen WebView2 下载链接（`https://go.microsoft.com/fwlink/p/?LinkId=2124703`）；普通浏览器访问（`surface === "web"`）仅提示升级浏览器。

### 2.4 Windows 桌面壳层与 NSIS 安装器检测

- **Go 桌面壳层（`shell/webview2.go`、`shell/webview2_windows.go`、`shell/main.go`、`shell/bridge.go`）**：
  - 版本探测与 `mygo/internal/webview2` 对齐：优先检查 `WEBVIEW2_BROWSER_EXECUTABLE_FOLDER`（兼容 `Microsoft.WebView2.FixedVersionRuntime.<ver>.<arch>` 目录名提取），否则严格按 MyGo 的 `Stable -> Beta -> Dev -> Canary` 顺序先选定实际存在的运行目录（核验 `msedgewebview2.exe` 与对应架构 `EmbeddedBrowserWebView.dll`）后即锁定该通道，再从目录名或对应 `Clients\<guid>\pv` 解析版本，避免残留注册表或无版本号 Stable 目录误报低优先级通道版本。
  - 窗口创建前通过 `desktop.checkWebView2Runtime()` 与 `webViewReady` 原子门禁拦截：`OnSecondInstance`、`OnActivate`、`OnNotificationClick` 仅在 WebView2 可用后注册，且 `RevealWindow()` / `openWindow()` 均受 `webViewReady` 保护，防止弹窗期间重复双击应用触发重入 panic。
  - 若 WebView2 缺失，弹窗中直接展示完整官方下载地址并在 `OpenExternal` 失败时弹出手动复制提示后再退出。
- **Windows NSIS 安装器（`shell/installer.windows.nsh`）**：
  - 交互式安装期间按微软推荐的注册表方式读取 `HKLM`（32/64 位视图）与 `HKCU` 下 4 个 EdgeUpdate WebView2 通道的 `pv` 版本号（代表系统注册表记录）。
  - 缺失或低于 `110` 时弹出非阻塞中文提示（正文包含完整官方下载地址），点击「是」调用 `ExecShell` 打开下载页，若 `ExecShell` 失败再弹出手动访问提示；选择「否」仍可继续安装。
  - 静默安装（`/S`，含应用内自更新场景）严格跳过交互弹窗，不阻塞静默升级。

## 3. 测试覆盖与验证边界

### 已在本地自动化验证

- `overlay/files/apps/web/src/lib/webCompatPolyfills.test.ts`：校验原生属性实际删除后安装 polyfill 的核心与边界行为（含 `settingsSearch` 启动模块加载、TypedArray detached/BigInt/子类 `length` 覆盖校验、Set 迭代器 `next` 单次读取与 `next()`/`value` getter 抛错不误调 `return()`、`union`/`symmetricDifference` 规范顺序、`Promise.try` 自定义 `resolve`/`reject` 的 `this === undefined` 与抛错传播、`AbortSignal.any` 单次读取 `Symbol.iterator`、真实包装下的 `fetch` 流式正文取消、`Request.clone()`、`signal` 单次读取与 `fetch` 异常异步拒绝、`AbortSignal.timeout(-0.5)`、`ReadableStream.prototype.values`/`[Symbol.asyncIterator]`（含 `preventCancel` 与并发 `next()` + `return()` 锁释放）、`ArrayBuffer.transfer*` 预分配防丢数据与 `valueOf()` 缩放语义、`Response.json` 序列化前完整转换 `headers`/`status`/`statusText` 且单次读取继承属性等）。
- `overlay/files/apps/web/src/lib/bootError.browser.test.ts`：在真实 Chromium 中验证 `data-boot-error`、仅加载 `index.html` 内联样式时 `#boot-error-open-fallback` 默认隐藏（`display: none`）且 `openExternal` 失败后展开为 `grid`、桌面端与普通浏览器的旧内核提示区分、`Element.prototype.checkVisibility`（含 `display: contents`）、全局裸调用 `addEventListener` 传入组合信号不抛错，以及 `CSS.supports("color", "oklch(...)") === false` 时 `themePalette.ts` 输出 `#ffffff` 兼容色并正确计算为不透明背景。
- `overlay/files/apps/web/src/components/files/pdfCompatWorker.browser.test.ts` 与 `PdfViewer.browser.test.tsx`：在真实 Chromium 中同时模拟主线程缺少 `ReadableStream.prototype[Symbol.asyncIterator]` / `values` 且 Worker 删除 `Promise.withResolvers`、`ArrayBuffer.prototype.transferToFixedLength` 等 API 后加载 `pdf.worker.ts`，验证两页含字体 PDF 可正常渲染出非白画布像素并成功完成两页文本搜索提取（`getTextContent()`）。
- `overlay/files/apps/web/src/components/team/XtworkTeamView.browser.test.tsx`：验证宽屏（1200px）下频道栏直接显示（宽度 > 200px、无快速切换条）且团队管理抽屉可直接点击命中，窄屏（768px）下抽屉 `z-30` 位于遮罩 `z-20` 之上，640px 下自动切换为快速切换条，全程不依赖容器查询。
- `shell/webview2_test.go`：验证版本号解析、固定版本目录提取、残留 HKLM + 有效 HKCU 选择、无版本号且缺 `pv` 的 Stable 不回退误报 Beta、状态判定及 `webViewReady == false` 时的窗口创建重入拦截。
- `scripts/release-verification.test.mjs`：验证 `shell/installer.windows.nsh` 单源内联与关键结构；仅在探针返回 `ENOENT` 时跳过编译子测试，其他探针异常或非零退出码均直接失败。
- 构建产物与 GC 实测：验证生产构建仅产出一份 `pdf.worker-*.js` 且内置 polyfill 位于 PDF.js 之前；在 `--expose-gc` 下验证直传 `fetch`、仅注册 `abort`/`onabort` 监听器可正常取消触发，且 1,000 个无消费者废弃 `AbortSignal.any` 组合信号与监听器 100% 回收。

### 尚未在 macOS 本机验证的边界

- 真实 Windows 10/11 + WebView2 103 实机图形界面渲染（包括 Tailwind v4 现代 CSS 在旧内核下的细节表现）、系统默认浏览器唤起与下载体验。
- Windows Runner / 真机上的 `makensis` 安装器编译、交互式 WebView2 弹窗以及 `/S` 静默升级实测。

关联发布与分发规范见 [v0.2.0-release-and-distribution.md](v0.2.0-release-and-distribution.md)。
