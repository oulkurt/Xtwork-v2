package main

import (
	"context"
	"encoding/json/v2"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo"
)

func TestContextMenuPointDecodesWebCoordinates(t *testing.T) {
	var point *contextMenuPoint
	if err := json.Unmarshal([]byte(`{"x":68.5,"y":214.25}`), &point); err != nil {
		t.Fatal(err)
	}
	if point == nil || point.X != 68.5 || point.Y != 214.25 {
		t.Fatalf("unexpected popup coordinates: %+v", point)
	}
}

func TestPreloadInitIncludesBackendLogPath(t *testing.T) {
	desktop := &Desktop{
		server:  &backend{origin: "http://127.0.0.1:43123", secret: "test-secret"},
		dataDir: "/tmp/xtwork-isolated-profile",
	}
	init := desktop.preloadInit(branding{Name: "小瞳 Work", DisplayName: "小瞳 Work v2", StageLabel: "Latest"}, nil)
	want := filepath.Join("/tmp/xtwork-isolated-profile", "backend.log")
	if got := init["backendLogPath"]; got != want {
		t.Fatalf("unexpected backendLogPath: got %v, want %q", got, want)
	}
}

func TestWindowOptionsDarwin(t *testing.T) {
	brand := branding{Name: "小瞳 Work", DisplayName: "小瞳 Work v2", StageLabel: "Latest"}
	opts := windowOptions(brand, "darwin")
	if opts.Title != brand.DisplayName {
		t.Fatalf("unexpected Title: got %q, want %q", opts.Title, brand.DisplayName)
	}
	if opts.Width != 1200 || opts.Height != 800 {
		t.Fatalf("unexpected size: got %dx%d, want 1200x800", opts.Width, opts.Height)
	}
	if opts.MinWidth != 768 || opts.MinHeight != 500 {
		t.Fatalf("unexpected min size: got %dx%d, want 768x500", opts.MinWidth, opts.MinHeight)
	}
	if opts.TitleBarStyle != mygo.TitleBarHiddenInset {
		t.Fatalf("unexpected TitleBarStyle: got %q, want %q", opts.TitleBarStyle, mygo.TitleBarHiddenInset)
	}
	if opts.TitleBarHeight != 52 {
		t.Fatalf("unexpected TitleBarHeight: got %d, want 52", opts.TitleBarHeight)
	}
	if opts.TrafficLightPosition == nil || opts.TrafficLightPosition.X != 18 || opts.TrafficLightPosition.Y != 19 {
		t.Fatalf("unexpected TrafficLightPosition: got %+v, want {X:18 Y:19}", opts.TrafficLightPosition)
	}
}

func TestWindowOptionsLinux(t *testing.T) {
	brand := branding{Name: "小瞳 Work", DisplayName: "小瞳 Work v2", StageLabel: "Latest"}
	opts := windowOptions(brand, "linux")
	if opts.Title != brand.DisplayName {
		t.Fatalf("unexpected Title: got %q, want %q", opts.Title, brand.DisplayName)
	}
	if opts.Width != 1200 || opts.Height != 800 {
		t.Fatalf("unexpected size: got %dx%d, want 1200x800", opts.Width, opts.Height)
	}
	if opts.MinWidth != 768 || opts.MinHeight != 500 {
		t.Fatalf("unexpected min size: got %dx%d, want 768x500", opts.MinWidth, opts.MinHeight)
	}
	if opts.TitleBarStyle != mygo.TitleBarHiddenInset {
		t.Fatalf("unexpected TitleBarStyle: got %q, want %q", opts.TitleBarStyle, mygo.TitleBarHiddenInset)
	}
	if opts.TitleBarHeight != 52 {
		t.Fatalf("unexpected TitleBarHeight: got %d, want 52", opts.TitleBarHeight)
	}
	if opts.TrafficLightPosition != nil {
		t.Fatalf("expected nil TrafficLightPosition on linux, got %+v", opts.TrafficLightPosition)
	}
}

func TestPreloadDragRegionAndCornerRadiusHooks(t *testing.T) {
	required := []string{
		`.drag-region { --app-region: drag; }`,
		`[class~="[-webkit-app-region:drag]"] { --app-region: drag; }`,
		`.drag-region :is(button, input, textarea, select, a), [class~="[-webkit-app-region:no-drag]"] { --app-region: no-drag; }`,
		`.drag-region :is([role="button"], [role="tab"], [role="switch"], [role="checkbox"], [role="radio"], [role="combobox"], [role="menuitem"], summary, label) { --app-region: no-drag; }`,
		`syncWindowCornerRadius`,
		`native.on("xtwork:fullscreen", (value) => { fullscreen = value; syncWindowCornerRadius(); });`,
		`native.on("xtwork:window-state", () => { syncWindowCornerRadius(); });`,
		`document.documentElement.style.setProperty("--xtwork-window-radius", "0px")`,
		"document.documentElement.style.setProperty(\"--xtwork-window-radius\", `${radius}px`)",
		`document.documentElement.style.removeProperty("--xtwork-window-radius")`,
		`call("GetWindowCornerRadius")`,
		`.catch(() => {})`,
	}
	for _, needle := range required {
		if !strings.Contains(preload, needle) {
			t.Fatalf("preload.js missing expected snippet: %s", needle)
		}
	}
	if strings.Contains(preload, "::before") {
		t.Fatalf("preload.js must not rely on pseudo-element drag regions")
	}
	if strings.Contains(preload, "titlebar.insertRule") {
		t.Fatalf("preload.js must not accumulate titlebar.insertRule calls")
	}
	nodePath, err := exec.LookPath("node")
	if err != nil {
		return
	}
	script := `
const fs = require("fs");
const vm = require("vm");
const assert = require("assert");
const source = fs.readFileSync(0, "utf8");

(async () => {
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const props = new Map();
  const nativeHandlers = new Map();
  const windowHandlers = new Map();
  const radiusResponses = [
    () => Promise.resolve(8),
    () => Promise.resolve(0),
    () => Promise.resolve(8),
  ];
  let deferredResolve = null;
  radiusResponses.push(() => new Promise((resolve) => { deferredResolve = resolve; }));
  radiusResponses.push(() => Promise.resolve(20));
  radiusResponses.push(() => Promise.resolve(-1));
  radiusResponses.push(() => Promise.resolve(null));
  radiusResponses.push(() => Promise.resolve(0));

  const documentElement = {
    style: {
      setProperty: (k, v) => props.set(k, v),
      removeProperty: (k) => props.delete(k),
      getPropertyValue: (k) => props.get(k) ?? "",
    },
  };
  const win = {
    addEventListener: (name, fn) => {
      const list = windowHandlers.get(name) ?? [];
      list.push(fn);
      windowHandlers.set(name, list);
    },
    mygo: {
      call: (method) => {
        if (method === "Desktop.GetWindowCornerRadius") {
          const next = radiusResponses.shift();
          return next ? next() : Promise.resolve(0);
        }
        return Promise.resolve(null);
      },
      on: (name, fn) => {
        const list = nativeHandlers.get(name) ?? [];
        list.push(fn);
        nativeHandlers.set(name, list);
        return () => {};
      },
    },
  };
  win.top = win;

  class FakeCSSStyleSheet {
    replaceSync(text) { this.text = text; }
  }

  const sandbox = {
    window: win,
    location: { origin: "http://127.0.0.1:43123" },
    navigator: { language: "zh-CN" },
    document: { documentElement, adoptedStyleSheets: [] },
    CSSStyleSheet: FakeCSSStyleSheet,
    Object,
    Number,
    setTimeout,
    clearTimeout,
  };
  const fn = vm.runInNewContext("(" + source + ")", sandbox);
  fn({
    origin: "http://127.0.0.1:43123",
    wsOrigin: "ws://127.0.0.1:43123",
    bootstrapToken: "tok",
    platform: "windows",
    preferredLanguages: ["zh-CN"],
    backendLogPath: "/tmp/backend.log",
    branding: { baseName: "小瞳 Work", displayName: "小瞳 Work", stageLabel: "" },
  });

  await flush();
  assert.strictEqual(props.get("--xtwork-window-radius"), "8px");

  for (const h of nativeHandlers.get("xtwork:window-state") ?? []) h("maximize");
  await flush();
  assert.strictEqual(props.get("--xtwork-window-radius"), "0px");

  for (const h of nativeHandlers.get("xtwork:window-state") ?? []) h("unmaximize");
  await flush();
  assert.strictEqual(props.get("--xtwork-window-radius"), "8px");

  for (const h of nativeHandlers.get("xtwork:window-state") ?? []) h("unmaximize");
  for (const h of nativeHandlers.get("xtwork:fullscreen") ?? []) h(true);
  assert.strictEqual(props.get("--xtwork-window-radius"), "0px");
  deferredResolve(16);
  await flush();
  assert.strictEqual(props.get("--xtwork-window-radius"), "0px");

  for (const h of nativeHandlers.get("xtwork:fullscreen") ?? []) h(false);
  await flush();
  assert.strictEqual(props.get("--xtwork-window-radius"), "20px");

  for (const h of nativeHandlers.get("xtwork:window-state") ?? []) h("unmaximize");
  await flush();
  assert.strictEqual(props.has("--xtwork-window-radius"), false);

  props.set("--xtwork-window-radius", "12px");
  for (const h of nativeHandlers.get("xtwork:window-state") ?? []) h("unmaximize");
  await flush();
  assert.strictEqual(props.has("--xtwork-window-radius"), false);

  for (const h of windowHandlers.get("resize") ?? []) h();
  await new Promise((resolve) => setTimeout(resolve, 90));
  await flush();
  assert.strictEqual(props.get("--xtwork-window-radius"), "0px");

  const lateProps = new Map();
  const lateDocListeners = [];
  const lateDoc = {
    documentElement: null,
    adoptedStyleSheets: [],
    addEventListener: (name, fn, opts) => {
      lateDocListeners.push({ name, fn, opts });
    },
  };
  let lateRadiusCalls = 0;
  const lateWin = {
    addEventListener: () => {},
    mygo: {
      call: (method) => {
        if (method === "Desktop.GetWindowCornerRadius") {
          lateRadiusCalls += 1;
          return Promise.resolve(26);
        }
        return Promise.resolve(null);
      },
      on: () => () => {},
    },
  };
  lateWin.top = lateWin;
  const lateSandbox = {
    window: lateWin,
    location: { origin: "http://127.0.0.1:43123" },
    navigator: { language: "zh-CN" },
    document: lateDoc,
    CSSStyleSheet: FakeCSSStyleSheet,
    Object,
    Number,
    setTimeout,
    clearTimeout,
  };
  const lateFn = vm.runInNewContext("(" + source + ")", lateSandbox);
  lateFn({
    origin: "http://127.0.0.1:43123",
    wsOrigin: "ws://127.0.0.1:43123",
    bootstrapToken: "tok",
    platform: "darwin",
    preferredLanguages: ["zh-CN"],
    backendLogPath: "/tmp/backend.log",
    branding: { baseName: "小瞳 Work", displayName: "小瞳 Work", stageLabel: "" },
  });
  await flush();
  assert.strictEqual(lateRadiusCalls, 0);
  assert.strictEqual(lateDocListeners.length, 1);
  assert.strictEqual(lateDocListeners[0].name, "DOMContentLoaded");
  assert.strictEqual(lateDocListeners[0].opts.once, true);

  lateDoc.documentElement = {
    style: {
      setProperty: (k, v) => lateProps.set(k, v),
      removeProperty: (k) => lateProps.delete(k),
      getPropertyValue: (k) => lateProps.get(k) ?? "",
    },
  };
  lateDocListeners[0].fn();
  await flush();
  assert.strictEqual(lateRadiusCalls, 1);
  assert.strictEqual(lateProps.get("--xtwork-window-radius"), "26px");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
`
	cmd := exec.Command(nodePath, "-e", script)
	cmd.Stdin = strings.NewReader(preload)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("preload.js runtime verification failed: %v: %s", err, string(out))
	}
}

func TestNotificationsSupportedHeadlessAndDelegate(t *testing.T) {
	desktop := &Desktop{}
	if desktop.NotificationsSupported() {
		t.Fatal("expected NotificationsSupported() to be false when headless app is not ready")
	}
	desktop.notifySupported = func() bool { return true }
	if !desktop.NotificationsSupported() {
		t.Fatal("expected NotificationsSupported() to return true from delegate")
	}
	desktop.notifySupported = func() bool { return false }
	if desktop.NotificationsSupported() {
		t.Fatal("expected NotificationsSupported() to return false from delegate")
	}
}

func TestShowNotificationValidationAndDelivery(t *testing.T) {
	var called bool
	desktop := &Desktop{
		notifyShow: func(opts mygo.NotificationOptions) error {
			called = true
			return nil
		},
	}
	if err := desktop.ShowNotification(notificationOptions{Title: "   ", Body: "body"}); err == nil {
		t.Fatal("expected error for blank notification title")
	}
	if called {
		t.Fatal("notifier should not be called when validation fails")
	}

	var got mygo.NotificationOptions
	desktop.notifyShow = func(opts mygo.NotificationOptions) error {
		got = opts
		return nil
	}
	err := desktop.ShowNotification(notificationOptions{
		ID:       " note-1 ",
		Title:    " Hello ",
		Subtitle: " Sub ",
		Body:     " World ",
		Silent:   true,
		Group:    " todo ",
	})
	if err != nil {
		t.Fatalf("unexpected ShowNotification error: %v", err)
	}
	if got.ID != "note-1" || got.Title != "Hello" || got.Subtitle != "Sub" || got.Body != "World" || !got.Silent || got.Group != "todo" {
		t.Fatalf("unexpected normalized options: %+v", got)
	}

	headless := &Desktop{}
	if err := headless.ShowNotification(notificationOptions{Title: "Hello"}); err == nil {
		t.Fatal("expected error when headless desktop app is not ready")
	}
	headless.RevealWindow()
}

func TestPreloadExposesNotificationBridge(t *testing.T) {
	for _, needle := range []string{
		`showNotification: (options) => call("ShowNotification", options)`,
		`notificationsSupported: () => call("NotificationsSupported")`,
	} {
		if !strings.Contains(preload, needle) {
			t.Fatalf("preload.js missing expected snippet: %s", needle)
		}
	}
	nodePath, err := exec.LookPath("node")
	if err != nil {
		return
	}
	script := `
const fs = require("fs");
const vm = require("vm");
const assert = require("assert");
const source = fs.readFileSync(0, "utf8");

(async () => {
  const calls = [];
  const win = {
    addEventListener: () => {},
    mygo: {
      call: (method, ...args) => {
        calls.push({ method, args });
        if (method === "Desktop.NotificationsSupported") return Promise.resolve(true);
        if (method === "Desktop.ShowNotification") return Promise.resolve(null);
        return Promise.resolve(0);
      },
      on: () => () => {},
    },
  };
  win.top = win;
  class FakeCSSStyleSheet { replaceSync() {} }
  const sandbox = {
    window: win,
    location: { origin: "http://127.0.0.1:43123" },
    navigator: { language: "zh-CN" },
    document: { documentElement: null, adoptedStyleSheets: [], addEventListener: () => {} },
    CSSStyleSheet: FakeCSSStyleSheet,
    Object,
    Number,
    setTimeout,
    clearTimeout,
  };
  const fn = vm.runInNewContext("(" + source + ")", sandbox);
  fn({
    origin: "http://127.0.0.1:43123",
    wsOrigin: "ws://127.0.0.1:43123",
    bootstrapToken: "tok",
    platform: "darwin",
    preferredLanguages: ["zh-CN"],
    backendLogPath: "/tmp/backend.log",
    branding: { baseName: "小瞳 Work", displayName: "小瞳 Work", stageLabel: "" },
  });

  const supported = await win.desktopBridge.notificationsSupported();
  assert.strictEqual(supported, true);
  await win.desktopBridge.showNotification({ id: "n1", title: "Test", body: "Body", silent: true, group: "g1" });

  const supportedCall = calls.find((c) => c.method === "Desktop.NotificationsSupported");
  assert.ok(supportedCall);
  assert.deepStrictEqual(supportedCall.args, []);

  const showCall = calls.find((c) => c.method === "Desktop.ShowNotification");
  assert.ok(showCall);
  assert.deepStrictEqual(showCall.args, [{ id: "n1", title: "Test", body: "Body", silent: true, group: "g1" }]);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
`
	cmd := exec.Command(nodePath, "-e", script)
	cmd.Stdin = strings.NewReader(preload)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("preload.js notification runtime verification failed: %v: %s", err, string(out))
	}
}

func TestComposerDraftsClientStatePersistenceIsolationAndErrors(t *testing.T) {
	dirA := t.TempDir()
	dirB := t.TempDir()

	desktopA1 := &Desktop{
		server:  &backend{origin: "http://127.0.0.1:41001"},
		dataDir: dirA,
	}
	desktopA2 := &Desktop{
		server:  &backend{origin: "http://127.0.0.1:49002"},
		dataDir: dirA,
	}
	desktopB := &Desktop{
		server:  &backend{origin: "http://127.0.0.1:49003"},
		dataDir: dirB,
	}

	initial, err := desktopA1.ReadClientState("composer-drafts")
	if err != nil {
		t.Fatalf("unexpected initial read error: %v", err)
	}
	if initial != nil {
		t.Fatalf("expected nil initial state, got %q", *initial)
	}

	payload := `{"version":9,"state":{"draftsByThreadKey":{"env-1:leader-1":{"prompt":"跨端口草稿","attachments":[{"id":"img-1","name":"a.png","mimeType":"image/png","sizeBytes":3,"dataUrl":"data:image/png;base64,YQ=="}]}},"draftThreadsByThreadKey":{},"logicalProjectDraftThreadKeyByLogicalProjectKey":{}}}`
	if err := desktopA1.WriteClientState("composer-drafts", payload); err != nil {
		t.Fatalf("unexpected write error: %v", err)
	}

	draftPath := filepath.Join(dirA, "composer-drafts.json")
	info, err := os.Stat(draftPath)
	if err != nil {
		t.Fatalf("expected composer-drafts.json to exist: %v", err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 permissions, got %o", info.Mode().Perm())
	}

	restored, err := desktopA2.ReadClientState("composer-drafts")
	if err != nil {
		t.Fatalf("unexpected cross-port read error: %v", err)
	}
	if restored == nil || *restored != payload {
		t.Fatalf("unexpected restored payload: got %v, want %q", restored, payload)
	}

	isolated, err := desktopB.ReadClientState("composer-drafts")
	if err != nil {
		t.Fatalf("unexpected isolated dir read error: %v", err)
	}
	if isolated != nil {
		t.Fatalf("expected isolated data dir to be empty, got %q", *isolated)
	}

	if err := desktopA1.WriteClientState("composer-drafts", "{not valid json"); err == nil {
		t.Fatal("expected error for invalid JSON")
	}
	afterInvalid, err := desktopA2.ReadClientState("composer-drafts")
	if err != nil || afterInvalid == nil || *afterInvalid != payload {
		t.Fatalf("invalid write must preserve prior draft: got %v, err=%v", afterInvalid, err)
	}

	oversized := `{"p":"` + strings.Repeat("a", maxComposerDraftsBytes) + `"}`
	if err := desktopA1.WriteClientState("composer-drafts", oversized); err == nil {
		t.Fatal("expected error for oversized composer drafts payload")
	}
	afterOversized, err := desktopA2.ReadClientState("composer-drafts")
	if err != nil || afterOversized == nil || *afterOversized != payload {
		t.Fatalf("oversized write must preserve prior draft: got %v, err=%v", afterOversized, err)
	}

	if err := desktopA2.WriteClientState("composer-drafts", "null"); err != nil {
		t.Fatalf("unexpected clear error: %v", err)
	}
	if _, err := os.Stat(draftPath); !os.IsNotExist(err) {
		t.Fatalf("expected composer-drafts.json to be removed after clear, err=%v", err)
	}
	cleared, err := desktopA2.ReadClientState("composer-drafts")
	if err != nil || cleared != nil {
		t.Fatalf("expected nil after clear, got %v, err=%v", cleared, err)
	}

	if err := os.WriteFile(draftPath, []byte("{corrupt"), 0o600); err != nil {
		t.Fatalf("failed to write corrupt fixture: %v", err)
	}
	if _, err := desktopA2.ReadClientState("composer-drafts"); err == nil {
		t.Fatal("expected corrupt composer-drafts.json to return error instead of nil")
	}

	if err := os.Remove(draftPath); err != nil {
		t.Fatalf("failed to remove corrupt fixture: %v", err)
	}
	if err := os.Mkdir(draftPath, 0o700); err != nil {
		t.Fatalf("failed to create directory fixture: %v", err)
	}
	if _, err := desktopA2.ReadClientState("composer-drafts"); err == nil {
		t.Fatal("expected unreadable composer-drafts path to return error")
	}

	if _, err := desktopA1.ReadClientState("unknown-state"); err == nil {
		t.Fatal("expected unknown desktop state kind to fail")
	}
}

func TestExitFlushCoordinatorLifecycleAndUserChoice(t *testing.T) {
	t.Run("proceeds without confirmation when flush succeeds", func(t *testing.T) {
		var coord exitFlushCoordinator
		win := &mygo.Window{}
		proceeded := make(chan struct{}, 1)
		var confirmCalls atomic.Int32
		var flushCalls atomic.Int32
		blockFlush := make(chan struct{})

		if coord.handle(
			win,
			true,
			200*time.Millisecond,
			func(ctx context.Context) bool {
				flushCalls.Add(1)
				<-blockFlush
				return true
			},
			func() bool {
				confirmCalls.Add(1)
				return false
			},
			func() {
				proceeded <- struct{}{}
			},
		) {
			t.Fatal("first handle must defer exit until flush completes")
		}
		if coord.handle(win, false, 200*time.Millisecond, func(context.Context) bool {
			flushCalls.Add(1)
			return true
		}, nil, nil) {
			t.Fatal("concurrent window close while app exit is flushing must stay deferred without duplicate flush")
		}
		close(blockFlush)

		select {
		case <-proceeded:
		case <-time.After(time.Second):
			t.Fatal("timed out waiting for proceed")
		}
		if flushCalls.Load() != 1 {
			t.Fatalf("expected exactly 1 flush call, got %d", flushCalls.Load())
		}
		if confirmCalls.Load() != 0 {
			t.Fatalf("expected no confirmation dialog on successful flush, got %d", confirmCalls.Load())
		}
		if !coord.handle(win, true, 200*time.Millisecond, nil, nil, nil) {
			t.Fatal("approved quit must allow OnBeforeQuit immediately")
		}
		if !coord.handle(win, false, 200*time.Millisecond, nil, nil, nil) {
			t.Fatal("approved quit must allow OnClose immediately")
		}
	})

	t.Run("relaunch uses explicit Relaunch on approval and cancel does not poison later normal quit", func(t *testing.T) {
		var coord exitFlushCoordinator
		win := &mygo.Window{}
		confirmStarted := make(chan struct{}, 1)
		confirmDecision := make(chan bool, 1)
		var relaunchCalls atomic.Int32
		var quitCalls atomic.Int32

		if coord.handle(
			win,
			true,
			200*time.Millisecond,
			func(context.Context) bool { return false },
			func() bool {
				confirmStarted <- struct{}{}
				return <-confirmDecision
			},
			func() { relaunchCalls.Add(1) },
		) {
			t.Fatal("expected relaunch attempt to defer until flushed")
		}
		select {
		case <-confirmStarted:
		case <-time.After(time.Second):
			t.Fatal("expected confirmation prompt on failed flush before relaunch")
		}
		confirmDecision <- false

		deadline := time.Now().Add(time.Second)
		for coord.isRunning() && time.Now().Before(deadline) {
			time.Sleep(5 * time.Millisecond)
		}
		if relaunchCalls.Load() != 0 {
			t.Fatalf("canceled relaunch must not call Relaunch, got %d", relaunchCalls.Load())
		}

		quitProceeded := make(chan struct{}, 1)
		if coord.handle(
			win,
			true,
			200*time.Millisecond,
			func(context.Context) bool { return true },
			nil,
			func() {
				quitCalls.Add(1)
				quitProceeded <- struct{}{}
			},
		) {
			t.Fatal("later normal quit must run fresh flush after canceled relaunch")
		}
		select {
		case <-quitProceeded:
		case <-time.After(time.Second):
			t.Fatal("expected later normal quit to proceed")
		}
		if quitCalls.Load() != 1 || relaunchCalls.Load() != 0 {
			t.Fatalf("expected normal quit=1 and relaunch=0, got quit=%d relaunch=%d", quitCalls.Load(), relaunchCalls.Load())
		}

		var relaunchCoord exitFlushCoordinator
		relaunchProceeded := make(chan struct{}, 1)
		if relaunchCoord.handle(
			win,
			true,
			200*time.Millisecond,
			func(context.Context) bool { return true },
			nil,
			func() { relaunchProceeded <- struct{}{} },
		) {
			t.Fatal("expected first relaunch handle to defer")
		}
		select {
		case <-relaunchProceeded:
		case <-time.After(time.Second):
			t.Fatal("expected successful relaunch to invoke Relaunch callback")
		}
		if !relaunchCoord.handle(win, true, 200*time.Millisecond, nil, nil, nil) {
			t.Fatal("OnBeforeQuit triggered by Relaunch must pass through without preventing relaunch")
		}
		if !relaunchCoord.handle(win, false, 200*time.Millisecond, nil, nil, nil) {
			t.Fatal("OnClose triggered by Relaunch must pass through without preventing relaunch")
		}
	})

	t.Run("prevents duplicate dialog when window close and Cmd+Q race", func(t *testing.T) {
		var coord exitFlushCoordinator
		win := &mygo.Window{}
		confirmStarted := make(chan struct{}, 2)
		confirmDecision := make(chan bool, 2)
		var confirmCalls atomic.Int32
		windowClosed := make(chan struct{}, 1)

		if coord.handle(
			win,
			false,
			200*time.Millisecond,
			func(context.Context) bool { return false },
			func() bool {
				confirmCalls.Add(1)
				confirmStarted <- struct{}{}
				return <-confirmDecision
			},
			func() { windowClosed <- struct{}{} },
		) {
			t.Fatal("expected window close to defer")
		}
		select {
		case <-confirmStarted:
		case <-time.After(time.Second):
			t.Fatal("expected first confirmation dialog from window close")
		}

		if coord.handle(
			win,
			true,
			200*time.Millisecond,
			func(context.Context) bool { return false },
			func() bool {
				confirmCalls.Add(1)
				return true
			},
			func() { t.Error("racing Cmd+Q must not proceed while close confirmation is open") },
		) {
			t.Fatal("racing Cmd+Q must defer while window close dialog is active")
		}
		if confirmCalls.Load() != 1 {
			t.Fatalf("expected single confirmation dialog during close+Cmd+Q race, got %d", confirmCalls.Load())
		}

		confirmDecision <- true
		select {
		case <-windowClosed:
		case <-time.After(time.Second):
			t.Fatal("expected confirmed window close to proceed")
		}
		if !coord.handle(win, false, 200*time.Millisecond, nil, nil, nil) {
			t.Fatal("approved window close must pass through immediately")
		}
		coord.clearWindow(win)
	})

	t.Run("SessionEnding bypasses subsequent OnClose and cancels pending interactive confirm", func(t *testing.T) {
		var coord exitFlushCoordinator
		win := &mygo.Window{}
		coord.markQuitApproved()
		var flushCalls atomic.Int32
		var confirmCalls atomic.Int32

		if !coord.handle(
			win,
			false,
			200*time.Millisecond,
			func(context.Context) bool {
				flushCalls.Add(1)
				return false
			},
			func() bool {
				confirmCalls.Add(1)
				return false
			},
			func() { t.Error("SessionEnding OnClose must return true directly without async proceed") },
		) {
			t.Fatal("OnClose after SessionEnding markQuitApproved must return true synchronously")
		}
		if flushCalls.Load() != 0 || confirmCalls.Load() != 0 {
			t.Fatalf("SessionEnding OnClose must not run async flush or dialog, got flush=%d confirm=%d", flushCalls.Load(), confirmCalls.Load())
		}

		var racingCoord exitFlushCoordinator
		flushStarted := make(chan struct{})
		releaseFlush := make(chan struct{})
		racingCoord.handle(
			win,
			false,
			200*time.Millisecond,
			func(context.Context) bool {
				close(flushStarted)
				<-releaseFlush
				return false
			},
			func() bool {
				t.Error("must not show confirmation after SessionEnding arrived")
				return false
			},
			func() { t.Error("must not call proceed after SessionEnding arrived") },
		)
		<-flushStarted
		racingCoord.markQuitApproved()
		close(releaseFlush)
		deadline := time.Now().Add(time.Second)
		for racingCoord.isRunning() && time.Now().Before(deadline) {
			time.Sleep(5 * time.Millisecond)
		}
		if racingCoord.isRunning() {
			t.Fatal("expected racing flush goroutine to finish cleanly after SessionEnding")
		}
	})

	t.Run("prompts on bounded unfinished write and skips confirmation on non-interactive exit", func(t *testing.T) {
		var timeoutCoord exitFlushCoordinator
		win := &mygo.Window{}
		confirmCalled := make(chan struct{}, 1)
		proceeded := make(chan struct{}, 1)
		start := time.Now()
		timeoutCoord.handle(
			win,
			true,
			50*time.Millisecond,
			func(ctx context.Context) bool {
				<-ctx.Done()
				return false
			},
			func() bool {
				confirmCalled <- struct{}{}
				return true
			},
			func() {
				proceeded <- struct{}{}
			},
		)
		select {
		case <-confirmCalled:
		case <-time.After(time.Second):
			t.Fatal("expected confirmation when bounded flush reports unfinished write")
		}
		select {
		case <-proceeded:
		case <-time.After(time.Second):
			t.Fatal("timed out waiting for confirmed exit after bounded flush timeout")
		}
		if elapsed := time.Since(start); elapsed > 500*time.Millisecond {
			t.Fatalf("expected bounded flush timeout, took %v", elapsed)
		}

		var forcedCoord exitFlushCoordinator
		forcedProceeded := make(chan struct{}, 1)
		forcedCoord.handle(
			win,
			true,
			50*time.Millisecond,
			func(context.Context) bool { return false },
			nil,
			func() { forcedProceeded <- struct{}{} },
		)
		select {
		case <-forcedProceeded:
		case <-time.After(time.Second):
			t.Fatal("non-interactive exit must not block even when flush returns false")
		}
	})
}

func TestFlushComposerDraftsEvalResultsAndDialogErrors(t *testing.T) {
	desktop := &Desktop{dataDir: t.TempDir()}
	ctx := context.Background()

	if !desktop.flushComposerDraftsWithEval(ctx, func(context.Context, string) (any, error) {
		return true, nil
	}) {
		t.Fatal("explicit true (including unloaded page without hook) must succeed")
	}
	if desktop.flushComposerDraftsWithEval(ctx, func(context.Context, string) (any, error) {
		return false, nil
	}) {
		t.Fatal("explicit false must fail")
	}
	if desktop.flushComposerDraftsWithEval(ctx, func(context.Context, string) (any, error) {
		return nil, context.DeadlineExceeded
	}) {
		t.Fatal("EvalContext timeout before Go write starts must fail")
	}
	if desktop.flushComposerDraftsWithEval(ctx, func(context.Context, string) (any, error) {
		return nil, errors.New("js threw")
	}) {
		t.Fatal("JS exception during flush eval must fail")
	}
	if desktop.flushComposerDraftsWithEval(ctx, func(context.Context, string) (any, error) {
		return "not-a-bool", nil
	}) {
		t.Fatal("non-boolean eval result must fail")
	}
	if desktop.flushComposerDraftsWithEval(ctx, func(context.Context, string) (any, error) {
		return nil, nil
	}) {
		t.Fatal("nil eval result must fail")
	}
	if !desktop.flushComposerDraftsWithEval(ctx, nil) {
		t.Fatal("nil page/window with no active Go writes must succeed")
	}

	if !dialogConfirmedDiscard(mygo.MessageResult{Button: 1}, nil) {
		t.Fatal("explicit discard button click without error must confirm discard")
	}
	if dialogConfirmedDiscard(mygo.MessageResult{Button: 0}, nil) {
		t.Fatal("cancel button click must not confirm discard")
	}
	if dialogConfirmedDiscard(mygo.MessageResult{Button: 1}, errors.New("dialog failed")) {
		t.Fatal("dialog error must not silently confirm discarding drafts")
	}
}

func TestWaitClientStateWritesRespectsContextBound(t *testing.T) {
	desktop := &Desktop{dataDir: t.TempDir()}

	finished := make(chan struct{})
	desktop.clientStateWrites.begin()
	desktop.clientStateMu.Lock()
	go func() {
		time.Sleep(25 * time.Millisecond)
		desktop.clientStateMu.Unlock()
		desktop.clientStateWrites.end()
		close(finished)
	}()

	waitCtx, waitCancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer waitCancel()
	if !desktop.flushComposerDrafts(waitCtx, nil) {
		t.Fatal("expected in-flight client state write to complete within timeout")
	}
	<-finished

	stuckRelease := make(chan struct{})
	stuckDone := make(chan struct{})
	desktop.clientStateWrites.begin()
	desktop.clientStateMu.Lock()
	go func() {
		<-stuckRelease
		desktop.clientStateMu.Unlock()
		desktop.clientStateWrites.end()
		close(stuckDone)
	}()

	start := time.Now()
	shortCtx, shortCancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer shortCancel()
	if desktop.flushComposerDrafts(shortCtx, nil) {
		t.Fatal("expected stuck write flush to return false when context expires")
	}
	if elapsed := time.Since(start); elapsed > 300*time.Millisecond {
		t.Fatalf("expected flushComposerDrafts to respect timeout without blocking on mutex, took %v", elapsed)
	}

	close(stuckRelease)
	<-stuckDone
}

func TestPreloadComposerDraftsBridgeRuntime(t *testing.T) {
	nodePath, err := exec.LookPath("node")
	if err != nil {
		return
	}
	script := `
const fs = require("fs");
const vm = require("vm");
const assert = require("assert");
const source = fs.readFileSync(0, "utf8");

function mountPreload({ origin, locationOrigin, topMatchesWindow, handler, startup, sessionStorage, localStorage }) {
  const listeners = new Map();
  const win = {
    addEventListener: (event, fn) => listeners.set(event, fn),
    emit: (event, detail) => listeners.get(event)?.({ detail }),
    mygo: {
      call: (method, ...args) => handler(method, ...args),
      on: () => () => {},
    },
  };
  win.top = topMatchesWindow ? win : {};
  class FakeCSSStyleSheet { replaceSync() {} }
  const sandbox = {
    window: win,
    location: { origin: locationOrigin, pathname: "/" },
    sessionStorage,
    localStorage,
    queueMicrotask,
    navigator: { language: "zh-CN" },
    document: { documentElement: null, adoptedStyleSheets: [], addEventListener: () => {} },
    CSSStyleSheet: FakeCSSStyleSheet,
    Object,
    Number,
    setTimeout,
    clearTimeout,
  };
  const fn = vm.runInNewContext("(" + source + ")", sandbox);
  fn({
    startup,
    origin,
    wsOrigin: origin.replace(/^http/, "ws"),
    bootstrapToken: "tok",
    platform: "darwin",
    preferredLanguages: ["zh-CN"],
    backendLogPath: "/tmp/backend.log",
    branding: { baseName: "小瞳 Work", displayName: "小瞳 Work", stageLabel: "" },
  });
  return win;
}

(async () => {
  const store = new Map();
  let failRead = false;
  let failWrite = false;
  const calls = [];
  const win = mountPreload({
    origin: "http://127.0.0.1:43123",
    locationOrigin: "http://127.0.0.1:43123",
    topMatchesWindow: true,
    handler: async (method, ...args) => {
      calls.push({ method, args });
      if (method === "Desktop.ReadClientState") {
        if (failRead) throw new Error("read failed");
        return store.has(args[0]) ? store.get(args[0]) : null;
      }
      if (method === "Desktop.WriteClientState") {
        if (failWrite) throw new Error("write failed");
        store.set(args[0], args[1]);
        return null;
      }
      return 0;
    },
  });

  assert.strictEqual(await win.desktopBridge.getComposerDrafts(), null);
  const sample = JSON.stringify({ version: 9, state: { draftsByThreadKey: { "env:t1": { prompt: "hello", attachments: [] } } } });
  assert.strictEqual(await win.desktopBridge.setComposerDrafts(sample), true);
  assert.strictEqual(await win.desktopBridge.getComposerDrafts(), sample);
  assert.strictEqual(await win.desktopBridge.setComposerDrafts(null), true);
  assert.strictEqual(store.get("composer-drafts"), "null");
  assert.strictEqual(await win.desktopBridge.getComposerDrafts(), null);

  const storage = () => {
    const values = new Map();
    return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  };
  const launch = (port, startedAt, localStorage, sessionStorage) => {
    const origin = "http://127.0.0.1:" + port;
    return mountPreload({
      origin, locationOrigin: origin, topMatchesWindow: true, localStorage, sessionStorage,
      startup: { returning: false, ...JSON.parse(store.get("startup") ?? "{}"), startedAt },
      handler: async (method, key, value) => {
        if (method === "Desktop.WriteClientState") store.set(key, value);
      },
    });
  };
  const firstStorage = storage();
  const first = launch(43123, 1, firstStorage, storage());
  assert.strictEqual(first.__xtworkStartup.returning, false);
  firstStorage.setItem("t3code:theme", "ocean");
  firstStorage.setItem("unrelated", "private");
  first.emit("xtwork:onboarding", false);
  const appliedTheme = "t3code:default-theme-applied:v2:env-1";
  const appliedAppearance = "t3code:default-appearance-applied:v1:env-1";
  const other = "t3code:default-theme-applied:v2:env-2";
  const extra = appliedTheme + ":private";
  firstStorage.setItem(other, "private");
  firstStorage.setItem(extra, "private");
  first.emit("xtwork:theme", extra);
  first.emit("xtwork:theme");
  firstStorage.setItem(appliedTheme, "grove@1");
  first.emit("xtwork:theme", appliedTheme);
  firstStorage.setItem(appliedAppearance, "dark@1");
  first.emit("xtwork:theme", appliedAppearance);
  await Promise.resolve();
  firstStorage.setItem("t3code:theme-appearance-mode", "light");
  first.emit("xtwork:theme");
  await Promise.resolve();
  const nextStorage = storage();
  const session = storage();
  const next = launch(49999, 2, nextStorage, session);
  assert.strictEqual(next.__xtworkStartup.returning, true);
  assert.strictEqual(nextStorage.getItem("t3code:theme"), "ocean");
  assert.strictEqual(nextStorage.getItem("t3code:theme-appearance-mode"), "light");
  assert.strictEqual(nextStorage.getItem(appliedTheme), "grove@1");
  assert.strictEqual(nextStorage.getItem(appliedAppearance), "dark@1");
  assert.strictEqual(nextStorage.getItem(other), null);
  assert.strictEqual(nextStorage.getItem(extra), null);
  nextStorage.setItem(appliedTheme, "grove@2");
  next.emit("xtwork:theme", appliedTheme);
  await Promise.resolve();
  assert.strictEqual(JSON.parse(store.get("startup")).theme[appliedTheme], "grove@2");
  assert.strictEqual(nextStorage.getItem("unrelated"), null);
  assert.strictEqual(launch(49999, 2, nextStorage, session).__xtworkStartup, undefined);
  const reopened = launch(49999, 3, nextStorage, storage());
  assert.strictEqual(reopened.__xtworkStartup.returning, true);
  reopened.emit("xtwork:onboarding", true);
  assert.strictEqual(launch(50000, 4, storage(), storage()).__xtworkStartup.returning, false);

  failRead = true;
  await assert.rejects(() => win.desktopBridge.getComposerDrafts(), /read failed/);
  failRead = false;
  failWrite = true;
  await assert.rejects(() => win.desktopBridge.setComposerDrafts(sample), /write failed/);

  const untrustedOriginWin = mountPreload({
    origin: "http://127.0.0.1:43123",
    locationOrigin: "http://127.0.0.1:49999",
    topMatchesWindow: true,
    handler: async () => null,
  });
  assert.strictEqual(untrustedOriginWin.desktopBridge, undefined);

  const iframeWin = mountPreload({
    origin: "http://127.0.0.1:43123",
    locationOrigin: "http://127.0.0.1:43123",
    topMatchesWindow: false,
    handler: async () => null,
  });
  assert.strictEqual(iframeWin.desktopBridge, undefined);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
`
	cmd := exec.Command(nodePath, "-e", script)
	cmd.Stdin = strings.NewReader(preload)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("preload.js composer drafts runtime verification failed: %v: %s", err, string(out))
	}
}

func TestPickFoldersAndPickFiles(t *testing.T) {
	t.Run("PickFolders rejects non-primary environments without opening dialog", func(t *testing.T) {
		called := false
		desktop := &Desktop{
			openDialog: func(mygo.OpenDialogOptions) ([]string, error) {
				called = true
				return []string{"/tmp/a"}, nil
			},
		}
		got, err := desktop.PickFolders(folderOptions{TargetEnvironmentID: "ssh-remote"})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if called {
			t.Fatal("dialog must not open for non-primary target environment")
		}
		if got == nil || len(got) != 0 {
			t.Fatalf("expected non-nil empty slice, got %#v", got)
		}
	})

	t.Run("PickFolders passes multi-directory options and returns empty slice on cancel", func(t *testing.T) {
		var captured mygo.OpenDialogOptions
		desktop := &Desktop{
			openDialog: func(opts mygo.OpenDialogOptions) ([]string, error) {
				captured = opts
				return []string{"/tmp/skill-a", "/tmp/skill-b"}, nil
			},
		}
		got, err := desktop.PickFolders(folderOptions{InitialPath: "/tmp", TargetEnvironmentID: "primary"})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if !captured.Directory || !captured.Multiple || captured.DefaultPath != "/tmp" {
			t.Fatalf("unexpected OpenDialogOptions: %+v", captured)
		}
		if len(got) != 2 || got[0] != "/tmp/skill-a" || got[1] != "/tmp/skill-b" {
			t.Fatalf("unexpected returned paths: %#v", got)
		}

		desktop.openDialog = func(mygo.OpenDialogOptions) ([]string, error) {
			return nil, nil
		}
		cancelled, err := desktop.PickFolders(folderOptions{})
		if err != nil {
			t.Fatalf("unexpected cancel error: %v", err)
		}
		if cancelled == nil || len(cancelled) != 0 {
			t.Fatalf("expected empty non-nil slice on cancel, got %#v", cancelled)
		}
	})

	t.Run("PickFiles validates environment, applies default and custom filters, and handles cancel", func(t *testing.T) {
		called := false
		desktop := &Desktop{
			openDialog: func(mygo.OpenDialogOptions) ([]string, error) {
				called = true
				return []string{"/tmp/a.zip"}, nil
			},
		}
		rejected, err := desktop.PickFiles(pickFilesOptions{TargetEnvironmentID: "remote-1"})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if called || rejected == nil || len(rejected) != 0 {
			t.Fatalf("expected non-primary rejection without dialog, called=%v got=%#v", called, rejected)
		}

		var captured mygo.OpenDialogOptions
		desktop.openDialog = func(opts mygo.OpenDialogOptions) ([]string, error) {
			captured = opts
			return []string{"/tmp/pack.zip", "/tmp/demo.skill"}, nil
		}
		got, err := desktop.PickFiles(pickFilesOptions{InitialPath: "/tmp"})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if captured.Directory || !captured.Multiple || len(captured.Filters) != 1 {
			t.Fatalf("unexpected default PickFiles options: %+v", captured)
		}
		if len(captured.Filters[0].Extensions) != 2 || captured.Filters[0].Extensions[0] != "zip" || captured.Filters[0].Extensions[1] != "skill" {
			t.Fatalf("unexpected default filters: %+v", captured.Filters)
		}
		if len(got) != 2 || got[0] != "/tmp/pack.zip" || got[1] != "/tmp/demo.skill" {
			t.Fatalf("unexpected PickFiles result: %#v", got)
		}

		single := false
		desktop.openDialog = func(opts mygo.OpenDialogOptions) ([]string, error) {
			captured = opts
			return nil, nil
		}
		cancelled, err := desktop.PickFiles(pickFilesOptions{
			Multiple: &single,
			Filters:  []fileFilterOption{{Name: "Archives", Extensions: []string{".ZIP", " .skill "}}},
		})
		if err != nil {
			t.Fatalf("unexpected cancel error: %v", err)
		}
		if captured.Multiple {
			t.Fatal("expected Multiple=false when explicitly disabled")
		}
		if len(captured.Filters) != 1 || captured.Filters[0].Extensions[0] != "zip" || captured.Filters[0].Extensions[1] != "skill" {
			t.Fatalf("expected normalized filter extensions, got %+v", captured.Filters)
		}
		if cancelled == nil || len(cancelled) != 0 {
			t.Fatalf("expected empty non-nil slice on cancel, got %#v", cancelled)
		}
	})
}

func TestPreloadExposesMultiPickBridge(t *testing.T) {
	for _, needle := range []string{
		`pickFolders: (options = {}) => call("PickFolders", options)`,
		`pickFiles: (options = {}) => call("PickFiles", options)`,
	} {
		if !strings.Contains(preload, needle) {
			t.Fatalf("preload.js missing expected snippet: %s", needle)
		}
	}
}
