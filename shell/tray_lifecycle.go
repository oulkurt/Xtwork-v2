package main

import (
	"runtime"
	"strings"
	"sync"
)

type closeAction int

const (
	closeAllow closeAction = iota
	closeHideToTray
	closeRunExitGuard
)

type trayLifecycle struct {
	mu         sync.Mutex
	goos       string
	trayActive bool
	quitting   bool
}

func newTrayLifecycle(goos string) trayLifecycle {
	return trayLifecycle{goos: goos}
}

func (l *trayLifecycle) effectiveOS() string {
	if l.goos != "" {
		return l.goos
	}
	return runtime.GOOS
}

func (l *trayLifecycle) setTrayActive(active bool) {
	l.mu.Lock()
	l.trayActive = active
	l.mu.Unlock()
}

func (l *trayLifecycle) isTrayActive() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.trayActive
}

func (l *trayLifecycle) beginQuit() {
	l.mu.Lock()
	l.quitting = true
	l.mu.Unlock()
}

func (l *trayLifecycle) cancelQuit() {
	l.mu.Lock()
	l.quitting = false
	l.mu.Unlock()
}

func (l *trayLifecycle) isQuitting() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.quitting
}

func (l *trayLifecycle) closeDecision(starting, opening, quitApproved bool) closeAction {
	if starting || opening || quitApproved {
		return closeAllow
	}
	l.mu.Lock()
	quitting := l.quitting
	trayActive := l.trayActive
	goos := l.effectiveOS()
	l.mu.Unlock()
	if quitting {
		return closeAllow
	}
	if goos == "windows" && trayActive {
		return closeHideToTray
	}
	return closeRunExitGuard
}

type trayMenuLabels struct {
	show string
	quit string
}

func resolveTrayMenuLabels(appName string, preferredLanguages []string) trayMenuLabels {
	name := strings.TrimSpace(appName)
	if name == "" {
		name = "小瞳 Work"
	}
	if preferEnglishTrayLabels(preferredLanguages) {
		return trayMenuLabels{
			show: "Show " + name,
			quit: "Quit " + name,
		}
	}
	return trayMenuLabels{
		show: "显示" + name,
		quit: "退出" + name,
	}
}

func preferEnglishTrayLabels(preferredLanguages []string) bool {
	for _, raw := range preferredLanguages {
		lang := strings.ToLower(strings.TrimSpace(raw))
		if lang == "" {
			continue
		}
		if strings.HasPrefix(lang, "zh") {
			return false
		}
		if strings.HasPrefix(lang, "en") {
			return true
		}
		return false
	}
	return false
}

type revealableWindow interface {
	Show()
	IsMinimized() bool
	Restore()
	Focus()
}

type visibleRevealableWindow interface {
	revealableWindow
	IsVisible() bool
}

func revealWindow(win revealableWindow) {
	if win == nil {
		return
	}
	win.Show()
	if win.IsMinimized() {
		win.Restore()
	}
	win.Focus()
}

func prepareWindowForDialog(win visibleRevealableWindow) {
	if win == nil {
		return
	}
	if !win.IsVisible() || win.IsMinimized() {
		revealWindow(win)
	}
}
