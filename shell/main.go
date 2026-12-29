package main

import (
	"context"
	_ "embed"
	"encoding/json"
	"fmt"
	"log"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"syscall"
	"time"

	"github.com/egoist/mygo"
)

//go:embed preload.js
var preload string

var (
	fullscreenEvent  = mygo.NewEvent[bool]("xtwork:fullscreen")
	windowStateEvent = mygo.NewEvent[string]("xtwork:window-state")
	updateEvent      = mygo.NewEvent[updateState]("xtwork:update")
)

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func run() error {
	cfg, err := loadConfig()
	if err != nil {
		return err
	}
	mygo.App.SetName(cfg.brand.DisplayName)
	mygo.App.SetVersion(cfg.brand.Version)
	if !mygo.App.RequestSingleInstanceLock() {
		return nil
	}
	shutdown, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	ekBridge, err := startEventKitBridge(shutdown, loadNativeEventKitDriver(cfg.resources))
	if err != nil {
		return err
	}
	if ekBridge != nil {
		defer ekBridge.stop()
		cfg.eventKitURL = ekBridge.origin
		cfg.eventKitToken = ekBridge.token
	}
	server, err := startBackend(shutdown, cfg)
	if err != nil {
		return err
	}
	defer server.stop()
	desktop := &Desktop{
		server: server, dataDir: cfg.dataDir, brand: cfg.brand,
		clientDir: filepath.Join(filepath.Dir(cfg.serverEntry), "client"), starting: true,
		trayLifecycle: newTrayLifecycle(runtime.GOOS),
	}
	desktop.updates = placeholderUpdateState(cfg.brand.Version)
	go desktop.initUpdateState(cfg.brand.Version)
	mygo.Bind(desktop)
	notifyCtx, stopNotifications := context.WithCancel(shutdown)
	defer desktop.waitNotifications()
	defer stopNotifications()
	mygo.App.OnBeforeQuit(func(e *mygo.QuitEvent) {
		desktop.trayLifecycle.beginQuit()
		if desktop.starting || desktop.opening || e.SessionEnding || (shutdown.Err() != nil && desktop.exitGuard.isRunning()) {
			desktop.exitGuard.markQuitApproved()
			ctx, cancel := context.WithTimeout(context.Background(), sessionEndingWriteTimeout)
			desktop.waitClientStateWrites(ctx)
			cancel()
		} else {
			win := desktop.currentWindow()
			var confirm func() bool
			if shutdown.Err() == nil {
				confirm = func() bool {
					return desktop.confirmDiscardUnsavedDrafts(win, "退出", "仍然退出")
				}
			}
			if !desktop.exitGuard.handle(
				win,
				true,
				draftFlushTimeout,
				func(ctx context.Context) bool {
					return desktop.flushComposerDrafts(ctx, win)
				},
				confirm,
				mygo.App.Quit,
			) {
				e.PreventDefault()
				return
			}
		}
		stopNotifications()
		ekBridge.stop()
		server.stop()
	})
	mygo.App.OnQuitCanceled(func() {
		desktop.trayLifecycle.cancelQuit()
	})
	mygo.App.OnQuit(func() {
		desktop.destroySystemTray()
	})

	mygo.App.WhenReady(func() {
		if !desktop.checkWebView2Runtime() {
			return
		}
		desktop.registerBootProtocol()
		mygo.App.OnSecondInstance(func([]string, string) { desktop.RevealWindow() })
		mygo.App.OnActivate(func(bool) { desktop.RevealWindow() })
		mygo.App.OnNotificationClick(func(string) { desktop.RevealWindow() })
		if desktop.currentWindow() == nil {
			desktop.openWindow(cfg.brand)
		}
		desktop.initSystemTray(cfg.brand)
		go desktop.awaitBackend(notifyCtx, ekBridge)
		go func() {
			<-shutdown.Done()
			mygo.App.Quit()
		}()
	})
	return mygo.App.Run()
}

func (d *Desktop) preloadInit(brand branding, lang []string) map[string]any {
	if lang == nil {
		lang = []string{}
	}
	return map[string]any{
		"origin":             d.server.origin,
		"wsOrigin":           "ws" + d.server.origin[len("http"):],
		"bootstrapToken":     bootstrapToken(d.server.secret, time.Now()),
		"platform":           runtime.GOOS,
		"preferredLanguages": lang,
		"backendLogPath":     backendLogPath(d.dataDir),
		"branding": map[string]string{
			"baseName": brand.Name, "displayName": brand.DisplayName, "stageLabel": brand.StageLabel,
		},
	}
}

func windowOptions(brand branding, goos string) mygo.WindowOptions {
	opts := mygo.WindowOptions{
		Title:          brand.DisplayName,
		Width:          1200,
		Height:         800,
		MinWidth:       768,
		MinHeight:      500,
		TitleBarStyle:  mygo.TitleBarHiddenInset,
		TitleBarHeight: 52,
	}
	if goos == "darwin" {
		opts.TrafficLightPosition = &mygo.Point{X: 18, Y: 19}
	}
	return opts
}

func (d *Desktop) openWindow(brand branding) {
	if !d.webViewReady.Load() {
		return
	}
	startup := d.startupHint()
	values := d.preloadInit(brand, mygo.App.PreferredLanguages())
	values["startup"] = startup
	init, err := json.Marshal(values)
	if err != nil {
		panic(err) // All values above are JSON strings or string arrays.
	}
	opts := windowOptions(brand, runtime.GOOS)
	opts.Hidden = true
	opts.Page = mygo.PageOptions{
		TrustedOrigins: []string{d.server.origin},
		PreloadScript:  "(" + preload + ")(" + string(init) + ");",
	}
	win := mygo.NewWindow(opts)
	d.setWindow(win)
	d.opening = true
	win.OnReadyToShow(func() {
		if d.currentWindow() == win {
			d.opening = false
			win.Show()
		}
	})
	win.OnClose(func(e *mygo.CloseEvent) {
		switch d.trayLifecycle.closeDecision(d.starting, d.opening, d.exitGuard.isQuitApproved()) {
		case closeAllow:
			return
		case closeHideToTray:
			e.PreventDefault()
			win.Hide()
			return
		}
		if !d.exitGuard.handle(
			win,
			false,
			draftFlushTimeout,
			func(ctx context.Context) bool {
				return d.flushComposerDrafts(ctx, win)
			},
			func() bool {
				return d.confirmDiscardUnsavedDrafts(win, "关闭窗口", "仍然关闭")
			},
			win.Close,
		) {
			e.PreventDefault()
		}
	})
	win.OnClosed(func() {
		d.clearWindow(win)
	})
	page := win.Page()
	offFailure := page.OnDidFailLoad(func(failure *mygo.LoadError) {
		if failure.URL == d.server.origin+"/" && d.currentWindow() == win {
			page.LoadHTML(`<meta charset="utf-8"><meta name="color-scheme" content="light dark"><main role="alert">工作区加载失败。<a href="`+d.server.origin+`/">重试</a></main>`, "mygo://localhost/")
		}
	})
	page.OnDidNavigate(func(url string) {
		if isSameOrigin(url, d.server.origin) {
			offFailure()
		}
	})
	page.OnWillNavigate(func(e *mygo.NavigateEvent) {
		if isSameOrigin(e.URL, d.server.origin) {
			return
		}
		e.PreventDefault()
		if e.UserInitiated {
			d.OpenExternal(e.URL)
		}
	})
	page.SetWindowOpenHandler(func(req mygo.WindowOpenRequest) *mygo.WindowOptions {
		if req.UserInitiated {
			if isSameOrigin(req.URL, d.server.origin) {
				page.LoadURL(req.URL)
			} else {
				d.OpenExternal(req.URL)
			}
		}
		return nil
	})
	win.OnEnterFullScreen(func() { _ = fullscreenEvent.Emit(win, true) })
	win.OnLeaveFullScreen(func() { _ = fullscreenEvent.Emit(win, false) })
	win.OnMaximize(func() { _ = windowStateEvent.Emit(win, "maximize") })
	win.OnUnmaximize(func() { _ = windowStateEvent.Emit(win, "unmaximize") })
	if !d.starting {
		page.LoadURL(d.server.origin + "/")
	} else {
		useProtocol := d.bootProtocolReady.Load()
		go func() {
			html := startupDocumentWithProtocol(d.clientDir, startup, useProtocol)
			if html != "" {
				baseURL := "mygo://localhost/"
				if useProtocol {
					baseURL = bootProtocolBaseURL
				}
				mygo.RunOnMain(func() {
					if d.starting && d.currentWindow() == win {
						page.LoadHTML(html, baseURL)
					}
				})
			}
		}()
	}
}

func isSameOrigin(rawURL, origin string) bool {
	parsed, err := url.Parse(rawURL)
	return err == nil && parsed.Scheme+"://"+parsed.Host == origin
}

func externalURL(rawURL string) error {
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return err
	}
	switch parsed.Scheme {
	case "https", "http":
		if parsed.Host != "" {
			return nil
		}
	case "mailto":
		if parsed.Opaque != "" {
			return nil
		}
	}
	return fmt.Errorf("unsupported external URL scheme %q", parsed.Scheme)
}
