# Windows 系统托盘常驻与关窗隐藏机制

本文档说明小瞳 Work v2 在 Windows 平台下的桌面壳层系统托盘（通知区域）常驻与窗口关闭生命周期设计，以及与未保存草稿保护、应用内更新重启和 NSIS 安装/卸载的协同约定。

## 设计目标与平台边界

- **仅作用于 Windows（`runtime.GOOS == "windows"`）**：通过 [tray_windows.go](../shell/tray_windows.go) 与 [tray_other.go](../shell/tray_other.go) 条件编译隔离，不改变 macOS 与 Linux 现有的窗口关闭及应用生命周期行为。
- **零运行时路径依赖**：托盘图标 [tray_icon_windows.png](../shell/tray_icon_windows.png) 由 [app-windows.png](../overlay/brand/icons/app-windows.png) 生成（64×64 RGBA PNG，兼容 Windows 高 DPI 缩放），通过 `//go:embed` 直接内嵌进 `xtwork-v2.exe`。
- **后台服务持续运行**：点击主窗口右上角 `×` 时仅隐藏窗口而不销毁 WebView2 与后端进程，保证领航员任务、IM 绑定连接与定时任务持续工作。

## 托盘交互约定

在 [main.go](../shell/main.go) 的 `mygo.App.WhenReady` 阶段调用 `desktop.initSystemTray(cfg.brand)` 初始化系统托盘：

- **托盘标识与提示**：固定 `ID: "main"` 以便 Windows 记住用户是否将图标固定显示在任务栏（而非折叠进溢出区）；`ToolTip` 使用 `cfg.brand.DisplayName`；彩色图标使用 `IconIsTemplate: false`。
- **左键单击（`tray.OnClick`）**：直接调用 `desktop.RevealWindow()` 唤起并聚焦主窗口。
- **右键单击（`tray.OnRightClick`）**：采用 `mygo` 推荐的临时菜单模式——按首选语言构建上下文菜单（中文默认 `显示小瞳 Work` / 分隔线 / `退出小瞳 Work`，英文首选语言为 `Show <name>` / `Quit <name>`），执行 `tray.SetMenu(menu)` -> `tray.PopUpMenu()` -> `tray.SetMenu(nil)`，保证左键单击始终直接唤起窗口而不会误弹菜单。
- **退出清理（`mygo.App.OnQuit`）**：调用 `desktop.destroySystemTray()` 触发 `tray.Destroy()` 并复位托盘状态，避免 Windows 通知区域残留幽灵图标。

## 窗口关闭与退出状态机

状态决策集中在 [tray_lifecycle.go](../shell/tray_lifecycle.go)（`trayLifecycle`）：

| 场景 | 判定结果 | 实际行为 |
| --- | --- | --- |
| 启动中或窗口打开中（`starting \|\| opening`） | `closeAllow` | 直接放行关闭，不隐藏未就绪启动页 |
| 已进入退出流程或已获退出审批（`quitting \|\| quitApproved`） | `closeAllow` | 直接放行关闭窗口，完成退出或重启 |
| Windows 且托盘已就绪（`trayActive == true`）且非退出中 | `closeHideToTray` | `e.PreventDefault()` 并调用 `win.Hide()`，保留窗口、草稿与后台进程 |
| Windows 但 `mygo.NewTray` 创建失败（`trayActive == false`） | `closeRunExitGuard` | 安全回退为原有 `exitGuard` 关闭流程，避免隐藏窗口后无托盘入口导致锁死 |
| macOS / Linux | `closeRunExitGuard` | 完全保持原有 `exitGuard` 关闭流程 |

### 关键竞态与异常路径处理

1. **`OnBeforeQuit`、`OnQuitCanceled` 与 `quitApproved` 双重保障**：
   - 第一轮 `OnBeforeQuit` 调用 `trayLifecycle.beginQuit()` 后，若需要异步等待草稿刷盘会调用 `e.PreventDefault()`；此时 `mygo` 立即触发 `OnQuitCanceled`，回调立刻调用 `trayLifecycle.cancelQuit()` 将 `quitting` 复位为 `false`。因此，即使用户随后在未保存草稿确认框中点击“取消”，`quitting` 也保持为 `false`，再次点击 `×` 仍会正确隐藏到托盘。
   - 待草稿刷盘成功或用户确认放弃后，`exitGuard` 将 `quitApproved` 置为 `true` 并再次触发 `mygo.App.Quit()`（或 `Relaunch()`）。第二轮 `OnBeforeQuit` 再次调用 `beginQuit()` 且直接放行，`win.OnClose` 同时检查 `quitting || d.exitGuard.isQuitApproved()` 双重放行，不隐式依赖 `OnQuitCanceled` 的同步派发顺序。
2. **隐藏窗口下的未保存草稿确认框**：
   - 在 [bridge.go](../shell/bridge.go) 的 `confirmDiscardUnsavedDrafts` 弹出 `mygo.Dialog.Message` 前，若主窗口存在且未销毁，通过 `mygo.RunOnMain` 在主线程同步调用 `prepareWindowForDialog` 检测窗口是否处于隐藏或最小化态；若是，则在主线程先执行 `Show()` / `Restore()` / `Focus()` 唤起窗口，再弹模态任务对话框，避免跨线程操作窗口句柄或让对话框附着在隐藏窗口上不可见。
3. **主窗口恢复（`RevealWindow`）与 Explorer 重启兜底**：
   - [bridge.go](../shell/bridge.go) 的 `RevealWindow` 统一通过 `revealWindow` 执行 `win.Show()`、在 `win.IsMinimized()` 时同步调用 `win.Restore()`，最后 `win.Focus()`。无论是左键点击托盘图标、重复启动快捷方式触发 `OnSecondInstance`，还是点击系统通知触发 `OnNotificationClick`，均可稳定将隐藏或最小化的主窗口拉回前台且不破坏最大化状态。
   - 若 Windows Explorer 异常重启后托盘图标短暂消失或未能恢复，用户仍可直接重新点击桌面或开始菜单中的应用图标，经单一实例锁触发 `OnSecondInstance` 将隐藏窗口唤回前台。

## 应用内更新重启与 NSIS 兼容性

- **应用内更新重启（[updates.go](../shell/updates.go)）**：`InstallUpdate` 经 `requestRelaunch` 完成草稿刷盘并审批通过后调用 `mygo.App.Relaunch()`；`Relaunch()` 触发 `OnBeforeQuit` 置 `quitting = true`（且 `quitApproved == true`）并放行 `win.OnClose`，随后在 `OnQuit` 销毁托盘图标并拉起新版本，不会被关窗隐藏逻辑拦截。
- **系统关机与注销（`e.SessionEnding`）**：`OnBeforeQuit` 收到 `e.SessionEnding == true` 时立即置 `quitting = true` 并 `markQuitApproved()`，在至多 200ms 同步等待写入后放行关窗并在 `OnQuit` 销毁托盘，不弹模态框、不阻塞系统会话结束。
- **NSIS 覆盖安装与卸载（[installer.windows.nsh](../shell/installer.windows.nsh)）**：`installer.windows.nsh` 仅负责安装/卸载目录安全校验、安装标记写入与受控清理（保持原脚本哈希与安装器守卫校验不变），进程关闭由 `mygo` 生成的 `CloseApp` / `un.CloseApp`（`closeAppPS1`）统一处理。若窗口正隐藏在托盘，或收到 `CloseMainWindow()`（`WM_CLOSE`）后触发隐藏到托盘，`CloseApp` / `un.CloseApp` 会在等待 10 秒后自动回退执行 `Stop-Process -Force` 清理 `$INSTDIR\` 下全部残留进程；因此覆盖升级与卸载绝不会卡死安装器，但该强制终止路径会跳过 `OnBeforeQuit` 回调（未保存草稿建议在手动升级前或通过托盘菜单正常退出完成刷盘）。

## 验证

- 状态机、草稿取消复位、更新重启、`SessionEnding`、隐藏/最小化恢复、多语言菜单文案与内嵌 PNG 资产校验位于 [tray_lifecycle_test.go](../shell/tray_lifecycle_test.go)。
- 桌面草稿跨端口持久化与退出刷盘机制见 [desktop-composer-drafts.md](desktop-composer-drafts.md)。
