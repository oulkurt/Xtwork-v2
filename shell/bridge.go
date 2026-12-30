package main

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/egoist/mygo"
)

// Desktop is the native bridge. MyGo allows calls from the T3 loopback origin.
type Desktop struct {
	server    *backend
	window    *mygo.Window
	dataDir   string
	brand     branding
	clientDir string
	starting  bool
	opening   bool

	windowMu          sync.Mutex
	webViewReady      atomic.Bool
	bootProtocolReady atomic.Bool
	trayMu            sync.Mutex
	tray              *systemTrayHandle
	trayLifecycle     trayLifecycle
	clientStateMu     sync.Mutex
	clientStateWrites writeTracker
	exitGuard         exitFlushCoordinator
	updateMu          sync.Mutex
	updates           updateState
	candidate         *mygo.Update
	notifyShow        func(mygo.NotificationOptions) error
	notifySupported   func() bool
	notifyMu          sync.Mutex
	notifyStopped     bool
	notifyWg          sync.WaitGroup
	voiceMuteSet      func(bool)
	voiceEarconPlay   func(string) error
	micPermCheck      func() string
	micPermRequest    func(context.Context) string
	openSysSettings   func(string) bool
	openDialog        func(mygo.OpenDialogOptions) ([]string, error)
}

func (d *Desktop) currentWindow() *mygo.Window {
	d.windowMu.Lock()
	defer d.windowMu.Unlock()
	return d.window
}

func (d *Desktop) setWindow(win *mygo.Window) {
	d.windowMu.Lock()
	defer d.windowMu.Unlock()
	d.window = win
}

func (d *Desktop) clearWindow(win *mygo.Window) {
	d.windowMu.Lock()
	if d.window == win {
		d.window = nil
	}
	d.windowMu.Unlock()
	d.exitGuard.clearWindow(win)
}

func (d *Desktop) GetLocalEnvironmentBearerToken(ctx context.Context) (string, error) {
	return d.server.bearerToken(ctx)
}

func (d *Desktop) initSystemTray(brand branding) {
	handle := setupSystemTray(d, brand)
	d.trayMu.Lock()
	d.tray = handle
	d.trayMu.Unlock()
}

func (d *Desktop) destroySystemTray() {
	d.trayMu.Lock()
	handle := d.tray
	d.tray = nil
	d.trayMu.Unlock()
	d.trayLifecycle.setTrayActive(false)
	handle.destroy()
}

func (d *Desktop) RevealWindow() {
	if d.server != nil && d.webViewReady.Load() && mygo.App.IsReady() {
		mygo.RunOnMain(func() {
			if !d.webViewReady.Load() {
				return
			}
			if win := d.currentWindow(); win != nil {
				if !d.opening {
					revealWindow(win)
				}
				return
			}
			d.openWindow(d.brand)
		})
	}
}

func (d *Desktop) GetWindowCornerRadius() float64 {
	win := d.currentWindow()
	if win == nil {
		return 0
	}
	return win.CornerRadius()
}

func (d *Desktop) SetTheme(theme string) {
	mygo.Theme.SetSource(mygo.ThemeSource(theme))
}

func (d *Desktop) GiveBadgeCount(count int) {
	mygo.App.SetBadgeCount(count)
}

type notificationOptions struct {
	ID       string `json:"id"`
	Title    string `json:"title"`
	Subtitle string `json:"subtitle"`
	Body     string `json:"body"`
	Silent   bool   `json:"silent"`
	Group    string `json:"group"`
}

func normalizeNotificationOptions(opts notificationOptions) (mygo.NotificationOptions, error) {
	title := strings.TrimSpace(opts.Title)
	if title == "" {
		return mygo.NotificationOptions{}, errors.New("notification title is required")
	}
	return mygo.NotificationOptions{
		ID:       strings.TrimSpace(opts.ID),
		Title:    title,
		Subtitle: strings.TrimSpace(opts.Subtitle),
		Body:     strings.TrimSpace(opts.Body),
		Silent:   opts.Silent,
		Group:    strings.TrimSpace(opts.Group),
	}, nil
}

func (d *Desktop) ShowNotification(opts notificationOptions) error {
	mygoOpts, err := normalizeNotificationOptions(opts)
	if err != nil {
		return err
	}
	if d.notifyShow != nil {
		return d.notifyShow(mygoOpts)
	}
	if !mygo.App.IsReady() {
		return errors.New("desktop application is not ready")
	}
	n := mygo.NewNotification(mygoOpts)
	n.OnClick(func() {
		d.RevealWindow()
	})
	return n.Show()
}

func (d *Desktop) NotificationsSupported() bool {
	if d.notifySupported != nil {
		return d.notifySupported()
	}
	if !mygo.App.IsReady() {
		return false
	}
	return mygo.NotificationsSupported()
}

func (d *Desktop) OpenExternal(rawURL string) bool {
	return externalURL(rawURL) == nil && mygo.Shell.OpenExternal(rawURL) == nil
}

type folderOptions struct {
	InitialPath         string `json:"initialPath"`
	TargetEnvironmentID string `json:"targetEnvironmentId"`
}

type fileFilterOption struct {
	Name       string   `json:"name"`
	Extensions []string `json:"extensions"`
}

type pickFilesOptions struct {
	InitialPath         string             `json:"initialPath"`
	TargetEnvironmentID string             `json:"targetEnvironmentId"`
	Filters             []fileFilterOption `json:"filters"`
	Multiple            *bool              `json:"multiple"`
}

func (d *Desktop) openDialogOrDefault(opts mygo.OpenDialogOptions) ([]string, error) {
	if d.openDialog != nil {
		return d.openDialog(opts)
	}
	return mygo.Dialog.Open(opts)
}

func normalizePickFileFilters(raw []fileFilterOption) []mygo.FileFilter {
	if len(raw) == 0 {
		return []mygo.FileFilter{
			{Name: "Skill Packages", Extensions: []string{"zip", "skill"}},
		}
	}
	out := make([]mygo.FileFilter, 0, len(raw))
	for _, f := range raw {
		exts := make([]string, 0, len(f.Extensions))
		for _, ext := range f.Extensions {
			cleaned := strings.TrimPrefix(strings.TrimSpace(strings.ToLower(ext)), ".")
			if cleaned != "" {
				exts = append(exts, cleaned)
			}
		}
		if len(exts) == 0 {
			continue
		}
		name := strings.TrimSpace(f.Name)
		if name == "" {
			name = "Files"
		}
		out = append(out, mygo.FileFilter{Name: name, Extensions: exts})
	}
	if len(out) == 0 {
		return []mygo.FileFilter{
			{Name: "Skill Packages", Extensions: []string{"zip", "skill"}},
		}
	}
	return out
}

func (d *Desktop) PickFolder(opts folderOptions) (*string, error) {
	if opts.TargetEnvironmentID != "" && opts.TargetEnvironmentID != "primary" {
		return nil, nil
	}
	paths, err := d.openDialogOrDefault(mygo.OpenDialogOptions{
		Parent: d.currentWindow(), DefaultPath: opts.InitialPath, Directory: true, CreateDirectories: true,
	})
	if err != nil || len(paths) == 0 {
		return nil, err
	}
	return &paths[0], nil
}

func (d *Desktop) PickFolders(opts folderOptions) ([]string, error) {
	if opts.TargetEnvironmentID != "" && opts.TargetEnvironmentID != "primary" {
		return []string{}, nil
	}
	paths, err := d.openDialogOrDefault(mygo.OpenDialogOptions{
		Parent:            d.currentWindow(),
		DefaultPath:       opts.InitialPath,
		Directory:         true,
		Multiple:          true,
		CreateDirectories: false,
	})
	if err != nil {
		return nil, err
	}
	if len(paths) == 0 {
		return []string{}, nil
	}
	return paths, nil
}

func (d *Desktop) PickFiles(opts pickFilesOptions) ([]string, error) {
	if opts.TargetEnvironmentID != "" && opts.TargetEnvironmentID != "primary" {
		return []string{}, nil
	}
	multiple := true
	if opts.Multiple != nil {
		multiple = *opts.Multiple
	}
	paths, err := d.openDialogOrDefault(mygo.OpenDialogOptions{
		Parent:      d.currentWindow(),
		DefaultPath: opts.InitialPath,
		Directory:   false,
		Multiple:    multiple,
		Filters:     normalizePickFileFilters(opts.Filters),
	})
	if err != nil {
		return nil, err
	}
	if len(paths) == 0 {
		return []string{}, nil
	}
	return paths, nil
}

type contextMenuItem struct {
	ID              string            `json:"id"`
	Label           string            `json:"label"`
	Detail          string            `json:"detail"`
	Disabled        bool              `json:"disabled"`
	Header          bool              `json:"header"`
	SeparatorBefore bool              `json:"separatorBefore"`
	Checked         *bool             `json:"checked"`
	Children        []contextMenuItem `json:"children"`
}

type contextMenuPoint struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
}

func (d *Desktop) ShowContextMenu(items []contextMenuItem, point *contextMenuPoint) *string {
	var selected *string
	menu := mygo.NewMenu(nativeMenuItems(items, func(id string) { selected = &id }))
	win := d.currentWindow()
	if point == nil {
		menu.Popup(win)
	} else {
		menu.PopupAt(win, int(math.Round(point.X)), int(math.Round(point.Y)))
	}
	return selected
}

func nativeMenuItems(items []contextMenuItem, selectItem func(string)) []*mygo.MenuItem {
	native := make([]*mygo.MenuItem, 0, len(items))
	for _, item := range items {
		if item.SeparatorBefore {
			native = append(native, mygo.Separator())
		}
		row := &mygo.MenuItem{
			ID: item.ID, Label: item.Label, Subtitle: item.Detail, Disabled: item.Disabled || item.Header,
			Click: func(*mygo.MenuItem, *mygo.Window) { selectItem(item.ID) },
		}
		if len(item.Children) != 0 {
			row.Submenu = nativeMenuItems(item.Children, selectItem)
		}
		if item.Checked != nil {
			row.Type, row.Checked = mygo.MenuItemCheckbox, *item.Checked
		}
		native = append(native, row)
	}
	return native
}

const (
	maxComposerDraftsBytes    = 32 << 20
	draftFlushTimeout         = 2 * time.Second
	sessionEndingWriteTimeout = 200 * time.Millisecond
)

type writeTracker struct {
	mu     sync.Mutex
	active int
	done   chan struct{}
}

func (w *writeTracker) begin() {
	w.mu.Lock()
	if w.active == 0 {
		w.done = make(chan struct{})
	}
	w.active++
	w.mu.Unlock()
}

func (w *writeTracker) end() {
	w.mu.Lock()
	w.active--
	if w.active == 0 && w.done != nil {
		close(w.done)
		w.done = nil
	}
	w.mu.Unlock()
}

func (w *writeTracker) wait(ctx context.Context) bool {
	w.mu.Lock()
	if w.active == 0 {
		w.mu.Unlock()
		return true
	}
	done := w.done
	w.mu.Unlock()
	select {
	case <-done:
		return true
	default:
	}
	select {
	case <-done:
		return true
	case <-ctx.Done():
		return false
	}
}

type exitFlushCoordinator struct {
	mu             sync.Mutex
	running        bool
	quitApproved   bool
	approvedWindow *mygo.Window
}

func (c *exitFlushCoordinator) markQuitApproved() {
	c.mu.Lock()
	c.quitApproved = true
	c.mu.Unlock()
}

func (c *exitFlushCoordinator) clearWindow(win *mygo.Window) {
	c.mu.Lock()
	if c.approvedWindow == win {
		c.approvedWindow = nil
	}
	c.mu.Unlock()
}

func (c *exitFlushCoordinator) isRunning() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.running
}

func (c *exitFlushCoordinator) isQuitApproved() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.quitApproved
}

func (c *exitFlushCoordinator) handle(
	win *mygo.Window,
	appExit bool,
	timeout time.Duration,
	flush func(context.Context) bool,
	confirmDiscard func() bool,
	proceed func(),
) bool {
	c.mu.Lock()
	if c.quitApproved || (!appExit && win != nil && c.approvedWindow == win) {
		c.mu.Unlock()
		return true
	}
	if c.running {
		c.mu.Unlock()
		return false
	}
	c.running = true
	c.mu.Unlock()

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), timeout)
		saved := true
		if flush != nil {
			saved = flush(ctx)
		}
		cancel()

		c.mu.Lock()
		if c.quitApproved {
			c.running = false
			c.mu.Unlock()
			return
		}
		c.mu.Unlock()

		allow := saved
		if !allow {
			if confirmDiscard == nil {
				allow = true
			} else {
				allow = confirmDiscard()
			}
		}

		c.mu.Lock()
		c.running = false
		if c.quitApproved {
			c.mu.Unlock()
			return
		}
		if allow {
			if appExit {
				c.quitApproved = true
			} else if win != nil {
				c.approvedWindow = win
			}
		}
		c.mu.Unlock()

		if allow && proceed != nil {
			proceed()
		}
	}()
	return false
}

func (d *Desktop) waitClientStateWrites(ctx context.Context) bool {
	return d.clientStateWrites.wait(ctx)
}

func evalFlushSucceeded(val any, err error) bool {
	if err != nil {
		return false
	}
	ok, isBool := val.(bool)
	return isBool && ok
}

func (d *Desktop) flushComposerDraftsWithEval(
	ctx context.Context,
	eval func(context.Context, string) (any, error),
) bool {
	saved := true
	if eval != nil {
		val, err := eval(
			ctx,
			"typeof window.__xtworkFlushComposerDrafts === 'function' ? window.__xtworkFlushComposerDrafts() : true",
		)
		if !evalFlushSucceeded(val, err) {
			saved = false
		}
	}
	if !d.waitClientStateWrites(ctx) {
		saved = false
	}
	return saved
}

func (d *Desktop) flushComposerDrafts(ctx context.Context, win *mygo.Window) bool {
	var eval func(context.Context, string) (any, error)
	if win != nil {
		if page := win.Page(); page != nil {
			eval = page.EvalContext
		}
	}
	return d.flushComposerDraftsWithEval(ctx, eval)
}

func dialogConfirmedDiscard(res mygo.MessageResult, err error) bool {
	return err == nil && res.Button == 1
}

func (d *Desktop) confirmDiscardUnsavedDrafts(win *mygo.Window, action, confirmButton string) bool {
	if !mygo.App.IsReady() {
		return false
	}
	if win != nil && !win.IsDestroyed() {
		mygo.RunOnMain(func() {
			if !win.IsDestroyed() {
				prepareWindowForDialog(win)
			}
		})
	}
	res, err := mygo.Dialog.Message(mygo.MessageOptions{
		Parent:             win,
		Type:               mygo.MessageWarning,
		Title:              d.brand.DisplayName,
		Message:            "草稿尚未保存",
		Detail:             "当前草稿未能确认保存成功，现在" + action + "可能会丢失未保存草稿，或导致旧草稿再次出现。",
		Buttons:            []string{"取消", confirmButton},
		DefaultButton:      0,
		CancelButton:       0,
		DestructiveButtons: []int{1},
	})
	return dialogConfirmedDiscard(res, err)
}

func (d *Desktop) requestRelaunch() {
	win := d.currentWindow()
	if d.exitGuard.handle(
		win,
		true,
		draftFlushTimeout,
		func(ctx context.Context) bool {
			return d.flushComposerDrafts(ctx, win)
		},
		func() bool {
			return d.confirmDiscardUnsavedDrafts(win, "重启更新", "仍然重启")
		},
		func() {
			mygo.App.Relaunch()
		},
	) {
		mygo.App.Relaunch()
	}
}

func (d *Desktop) ReadClientState(kind string) (*string, error) {
	d.clientStateMu.Lock()
	defer d.clientStateMu.Unlock()
	path, err := d.clientStatePath(kind)
	if err != nil {
		return nil, err
	}
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if kind == "composer-drafts" && !json.Valid(data) {
		return nil, errors.New("corrupt desktop composer drafts")
	}
	value := string(data)
	return &value, nil
}

func (d *Desktop) WriteClientState(kind, value string) error {
	d.clientStateWrites.begin()
	defer d.clientStateWrites.end()
	d.clientStateMu.Lock()
	defer d.clientStateMu.Unlock()
	path, err := d.clientStatePath(kind)
	if err != nil {
		return err
	}
	if kind == "composer-drafts" {
		if len(value) > maxComposerDraftsBytes {
			return errors.New("desktop state exceeds size limit")
		}
		if strings.TrimSpace(value) == "null" {
			err := os.Remove(path)
			if err != nil && !errors.Is(err, os.ErrNotExist) {
				return err
			}
			return nil
		}
	}
	if !json.Valid([]byte(value)) {
		return errors.New("desktop state must be JSON")
	}
	file, err := os.CreateTemp(d.dataDir, ".desktop-state-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, writeErr := file.WriteString(value)
	if err := errors.Join(writeErr, file.Close()); err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}

func (d *Desktop) clientStatePath(kind string) (string, error) {
	switch kind {
	case "client-settings", "connection-catalog", "composer-drafts", "startup":
		return filepath.Join(d.dataDir, kind+".json"), nil
	default:
		return "", errors.New("unknown desktop state file")
	}
}
