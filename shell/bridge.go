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

	"github.com/egoist/mygo"
)

// Desktop is the native bridge. MyGo allows calls from the T3 loopback origin.
type Desktop struct {
	server  *backend
	window  *mygo.Window
	dataDir string
	brand   branding

	windowMu        sync.Mutex
	clientStateMu   sync.Mutex
	updateMu        sync.Mutex
	updates         updateState
	candidate       *mygo.Update
	notifyShow      func(mygo.NotificationOptions) error
	notifySupported func() bool
	notifyWg        sync.WaitGroup
	voiceMuteSet    func(bool)
	voiceEarconPlay func(string) error
	micPermCheck    func() string
	micPermRequest  func(context.Context) string
	openSysSettings func(string) bool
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
	defer d.windowMu.Unlock()
	if d.window == win {
		d.window = nil
	}
}

func (d *Desktop) GetLocalEnvironmentBearerToken(ctx context.Context) (string, error) {
	return d.server.bearerToken(ctx)
}

func (d *Desktop) RevealWindow() {
	if win := d.currentWindow(); win != nil {
		win.Show()
		win.Focus()
		return
	}
	if d.server != nil && mygo.App.IsReady() {
		mygo.RunOnMain(func() {
			if win := d.currentWindow(); win != nil {
				win.Show()
				win.Focus()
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

func (d *Desktop) PickFolder(opts folderOptions) (*string, error) {
	if opts.TargetEnvironmentID != "" && opts.TargetEnvironmentID != "primary" {
		// T3's local folder chooser is only available for this process's machine.
		return nil, nil
	}
	paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
		Parent: d.currentWindow(), DefaultPath: opts.InitialPath, Directory: true, CreateDirectories: true,
	})
	if err != nil || len(paths) == 0 {
		return nil, err
	}
	return &paths[0], nil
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

const maxComposerDraftsBytes = 32 << 20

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
	case "client-settings", "connection-catalog", "composer-drafts":
		return filepath.Join(d.dataDir, kind+".json"), nil
	default:
		return "", errors.New("unknown desktop state file")
	}
}
