package main

import (
	"bytes"
	"context"
	"image/png"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo"
)

type fakeRevealWindow struct {
	visible   bool
	minimized bool
	calls     []string
}

func (w *fakeRevealWindow) Show() {
	w.visible = true
	w.calls = append(w.calls, "show")
}

func (w *fakeRevealWindow) IsVisible() bool {
	return w.visible
}

func (w *fakeRevealWindow) IsMinimized() bool {
	return w.minimized
}

func (w *fakeRevealWindow) Restore() {
	w.minimized = false
	w.calls = append(w.calls, "restore")
}

func (w *fakeRevealWindow) Focus() {
	w.calls = append(w.calls, "focus")
}

func TestTrayLifecycleCloseDecisionsByPlatformAndState(t *testing.T) {
	t.Run("windows with active tray hides window on normal close", func(t *testing.T) {
		lc := newTrayLifecycle("windows")
		lc.setTrayActive(true)
		if got := lc.closeDecision(false, false, false); got != closeHideToTray {
			t.Fatalf("expected closeHideToTray, got %v", got)
		}
	})

	t.Run("windows with inactive tray falls back to exit guard", func(t *testing.T) {
		lc := newTrayLifecycle("windows")
		lc.setTrayActive(false)
		if got := lc.closeDecision(false, false, false); got != closeRunExitGuard {
			t.Fatalf("expected closeRunExitGuard fallback when tray init failed, got %v", got)
		}
	})

	t.Run("windows starting or opening allows close immediately", func(t *testing.T) {
		lc := newTrayLifecycle("windows")
		lc.setTrayActive(true)
		if got := lc.closeDecision(true, false, false); got != closeAllow {
			t.Fatalf("expected closeAllow while starting, got %v", got)
		}
		if got := lc.closeDecision(false, true, false); got != closeAllow {
			t.Fatalf("expected closeAllow while opening, got %v", got)
		}
	})

	t.Run("windows quitApproved allows close even when quitting flag is false", func(t *testing.T) {
		lc := newTrayLifecycle("windows")
		lc.setTrayActive(true)
		if lc.isQuitting() {
			t.Fatal("expected initial quitting to be false")
		}
		if got := lc.closeDecision(false, false, true); got != closeAllow {
			t.Fatalf("expected closeAllow when quitApproved is true, got %v", got)
		}
	})

	t.Run("windows quitting allows close and OnQuitCanceled restores hide-to-tray", func(t *testing.T) {
		lc := newTrayLifecycle("windows")
		lc.setTrayActive(true)
		lc.beginQuit()
		if !lc.isQuitting() {
			t.Fatal("expected quitting to be true after beginQuit")
		}
		if got := lc.closeDecision(false, false, false); got != closeAllow {
			t.Fatalf("expected closeAllow while quitting, got %v", got)
		}
		lc.cancelQuit()
		if lc.isQuitting() {
			t.Fatal("expected quitting to be false after cancelQuit")
		}
		if got := lc.closeDecision(false, false, false); got != closeHideToTray {
			t.Fatalf("expected closeHideToTray after cancelQuit, got %v", got)
		}
	})

	t.Run("darwin and linux preserve non-tray close behavior", func(t *testing.T) {
		for _, goos := range []string{"darwin", "linux"} {
			lc := newTrayLifecycle(goos)
			if got := lc.closeDecision(false, false, false); got != closeRunExitGuard {
				t.Fatalf("%s: expected closeRunExitGuard, got %v", goos, got)
			}
			lc.setTrayActive(true)
			if got := lc.closeDecision(false, false, false); got != closeRunExitGuard {
				t.Fatalf("%s: must not hide to tray even if trayActive is toggled, got %v", goos, got)
			}
			if got := lc.closeDecision(true, false, false); got != closeAllow {
				t.Fatalf("%s: expected closeAllow while starting, got %v", goos, got)
			}
			lc.beginQuit()
			if got := lc.closeDecision(false, false, false); got != closeAllow {
				t.Fatalf("%s: expected closeAllow while quitting, got %v", goos, got)
			}
		}
	})
}

func TestTrayLifecycleIntegratedQuitCancelRelaunchAndSessionEnding(t *testing.T) {
	t.Run("tray quit canceled in draft dialog reveals hidden window and restores close-to-tray", func(t *testing.T) {
		lc := newTrayLifecycle("windows")
		lc.setTrayActive(true)
		var coord exitFlushCoordinator
		win := &mygo.Window{}
		fakeWin := &fakeRevealWindow{visible: false, minimized: false}

		confirmStarted := make(chan struct{}, 1)
		confirmDecision := make(chan bool, 1)
		var quitCalls atomic.Int32

		lc.beginQuit()
		allowed := coord.handle(
			win,
			true,
			100*time.Millisecond,
			func(context.Context) bool { return false },
			func() bool {
				prepareWindowForDialog(fakeWin)
				confirmStarted <- struct{}{}
				return <-confirmDecision
			},
			func() { quitCalls.Add(1) },
		)
		if allowed {
			t.Fatal("first OnBeforeQuit pass must defer for draft flush")
		}
		lc.cancelQuit()

		select {
		case <-confirmStarted:
		case <-time.After(time.Second):
			t.Fatal("timed out waiting for confirmation dialog")
		}
		if !fakeWin.visible {
			t.Fatal("hidden window must be revealed before showing draft discard dialog")
		}
		confirmDecision <- false

		deadline := time.Now().Add(time.Second)
		for coord.isRunning() && time.Now().Before(deadline) {
			time.Sleep(5 * time.Millisecond)
		}
		if quitCalls.Load() != 0 {
			t.Fatalf("canceled quit must not invoke proceed, got %d", quitCalls.Load())
		}
		if coord.isQuitApproved() {
			t.Fatal("canceled quit must leave quitApproved false")
		}
		if got := lc.closeDecision(false, false, coord.isQuitApproved()); got != closeHideToTray {
			t.Fatalf("subsequent window close after canceled quit must hide to tray, got %v", got)
		}
	})

	t.Run("tray quit approved proceeds through OnBeforeQuit and allows OnClose", func(t *testing.T) {
		lc := newTrayLifecycle("windows")
		lc.setTrayActive(true)
		var coord exitFlushCoordinator
		win := &mygo.Window{}
		proceeded := make(chan struct{}, 1)

		lc.beginQuit()
		if coord.handle(
			win,
			true,
			100*time.Millisecond,
			func(context.Context) bool { return true },
			nil,
			func() { proceeded <- struct{}{} },
		) {
			t.Fatal("first OnBeforeQuit pass must defer")
		}
		lc.cancelQuit()

		select {
		case <-proceeded:
		case <-time.After(time.Second):
			t.Fatal("timed out waiting for quit proceed")
		}

		if !coord.isQuitApproved() {
			t.Fatal("approved flush must set quitApproved true")
		}
		if got := lc.closeDecision(false, false, coord.isQuitApproved()); got != closeAllow {
			t.Fatalf("quitApproved alone must allow OnClose regardless of OnQuitCanceled timing, got %v", got)
		}

		lc.beginQuit()
		if !coord.handle(win, true, 100*time.Millisecond, nil, nil, nil) {
			t.Fatal("second OnBeforeQuit pass must pass through after approval")
		}
		if got := lc.closeDecision(false, false, coord.isQuitApproved()); got != closeAllow {
			t.Fatalf("OnClose during approved tray quit must allow close, got %v", got)
		}
	})

	t.Run("update relaunch passes OnBeforeQuit and allows OnClose without hiding to tray", func(t *testing.T) {
		lc := newTrayLifecycle("windows")
		lc.setTrayActive(true)
		var coord exitFlushCoordinator
		win := &mygo.Window{}
		relaunchTriggered := make(chan struct{}, 1)

		if coord.handle(
			win,
			true,
			100*time.Millisecond,
			func(context.Context) bool { return true },
			nil,
			func() { relaunchTriggered <- struct{}{} },
		) {
			t.Fatal("requestRelaunch must defer until flush completes")
		}
		select {
		case <-relaunchTriggered:
		case <-time.After(time.Second):
			t.Fatal("timed out waiting for Relaunch trigger")
		}

		lc.beginQuit()
		if !coord.handle(win, true, 100*time.Millisecond, nil, nil, nil) {
			t.Fatal("OnBeforeQuit triggered by Relaunch must pass through")
		}
		if got := lc.closeDecision(false, false, coord.isQuitApproved()); got != closeAllow {
			t.Fatalf("OnClose during update Relaunch must allow close, got %v", got)
		}
	})

	t.Run("SessionEnding immediately allows close without blocking", func(t *testing.T) {
		lc := newTrayLifecycle("windows")
		lc.setTrayActive(true)
		var coord exitFlushCoordinator
		win := &mygo.Window{}

		lc.beginQuit()
		coord.markQuitApproved()
		if got := lc.closeDecision(false, false, coord.isQuitApproved()); got != closeAllow {
			t.Fatalf("OnClose during SessionEnding must allow close, got %v", got)
		}
		if !coord.handle(win, false, 100*time.Millisecond, nil, nil, nil) {
			t.Fatal("exitGuard must allow close immediately after SessionEnding")
		}
	})
}

func TestRevealWindowAndPrepareWindowForDialog(t *testing.T) {
	t.Run("hidden window shows and focuses without redundant restore", func(t *testing.T) {
		w := &fakeRevealWindow{visible: false, minimized: false}
		revealWindow(w)
		want := []string{"show", "focus"}
		if len(w.calls) != len(want) || w.calls[0] != want[0] || w.calls[1] != want[1] {
			t.Fatalf("unexpected calls for hidden window: got %v, want %v", w.calls, want)
		}
		if !w.visible {
			t.Fatal("expected window to be visible")
		}
	})

	t.Run("minimized window shows restores and focuses", func(t *testing.T) {
		w := &fakeRevealWindow{visible: true, minimized: true}
		revealWindow(w)
		want := []string{"show", "restore", "focus"}
		if len(w.calls) != len(want) || w.calls[0] != want[0] || w.calls[1] != want[1] || w.calls[2] != want[2] {
			t.Fatalf("unexpected calls for minimized window: got %v, want %v", w.calls, want)
		}
		if w.minimized {
			t.Fatal("expected window to be restored from minimized state")
		}
	})

	t.Run("hidden and minimized window shows restores and focuses", func(t *testing.T) {
		w := &fakeRevealWindow{visible: false, minimized: true}
		prepareWindowForDialog(w)
		want := []string{"show", "restore", "focus"}
		if len(w.calls) != len(want) || w.calls[0] != want[0] || w.calls[1] != want[1] || w.calls[2] != want[2] {
			t.Fatalf("unexpected calls for hidden+minimized dialog prep: got %v, want %v", w.calls, want)
		}
	})

	t.Run("visible unminimized window is untouched by prepareWindowForDialog", func(t *testing.T) {
		w := &fakeRevealWindow{visible: true, minimized: false}
		prepareWindowForDialog(w)
		if len(w.calls) != 0 {
			t.Fatalf("expected no calls for already visible window, got %v", w.calls)
		}
	})

	t.Run("nil windows are safe no-ops", func(t *testing.T) {
		revealWindow(nil)
		prepareWindowForDialog(nil)
	})
}

func TestResolveTrayMenuLabels(t *testing.T) {
	zh := resolveTrayMenuLabels("小瞳 Work", []string{"zh-CN", "en-US"})
	if zh.show != "显示小瞳 Work" || zh.quit != "退出小瞳 Work" {
		t.Fatalf("unexpected zh labels: %+v", zh)
	}

	defaultLabels := resolveTrayMenuLabels("", nil)
	if defaultLabels.show != "显示小瞳 Work" || defaultLabels.quit != "退出小瞳 Work" {
		t.Fatalf("unexpected default labels: %+v", defaultLabels)
	}

	en := resolveTrayMenuLabels("小瞳 Work", []string{"en-US", "zh-CN"})
	if en.show != "Show 小瞳 Work" || en.quit != "Quit 小瞳 Work" {
		t.Fatalf("unexpected en labels: %+v", en)
	}

	other := resolveTrayMenuLabels("小瞳 Work", []string{"ja-JP"})
	if other.show != "显示小瞳 Work" || other.quit != "退出小瞳 Work" {
		t.Fatalf("unexpected fallback labels for other locale: %+v", other)
	}
}

func TestDestroySystemTrayResetsActiveFlagAndIsIdempotent(t *testing.T) {
	desktop := &Desktop{trayLifecycle: newTrayLifecycle("windows")}
	desktop.trayLifecycle.setTrayActive(true)
	desktop.destroySystemTray()
	if desktop.trayLifecycle.isTrayActive() {
		t.Fatal("expected destroySystemTray to clear trayActive")
	}
	desktop.destroySystemTray()
}

func TestTrayLifecycleConcurrentSafety(t *testing.T) {
	lc := newTrayLifecycle("windows")
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for j := 0; j < 200; j++ {
				lc.setTrayActive(j%2 == 0)
				if id%2 == 0 {
					lc.beginQuit()
					lc.cancelQuit()
				}
				_ = lc.closeDecision(false, false, j%3 == 0)
				_ = lc.isTrayActive()
				_ = lc.isQuitting()
			}
		}(i)
	}
	wg.Wait()
}

func TestWindowsTrayIconPNGAssetIsValidHighDPIPNG(t *testing.T) {
	data, err := os.ReadFile("tray_icon_windows.png")
	if err != nil {
		t.Fatalf("failed to read tray_icon_windows.png: %v", err)
	}
	cfg, err := png.DecodeConfig(bytes.NewReader(data))
	if err != nil {
		t.Fatalf("tray_icon_windows.png is not a valid PNG: %v", err)
	}
	if cfg.Width != cfg.Height || cfg.Width < 32 {
		t.Fatalf("expected square PNG >= 32x32, got %dx%d", cfg.Width, cfg.Height)
	}
}
