//go:build darwin

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"os/exec"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestDarwinEventKitDylibCompilationAndSmoke(t *testing.T) {
	if _, err := exec.LookPath("clang"); err != nil {
		t.Skip("clang not available")
	}
	outPath := filepath.Join(t.TempDir(), "libxtwork-eventkit.dylib")
	absRoot, err := filepath.Abs("..")
	if err != nil {
		t.Fatalf("resolve repo root: %v", err)
	}
	cmd := exec.Command(
		"clang",
		"-dynamiclib",
		"-O2",
		"-mmacosx-version-min=13.5",
		"-Werror=unguarded-availability-new",
		"-install_name", "@loader_path/libxtwork-eventkit.dylib",
		"-ffile-prefix-map="+absRoot+"=.",
		"-fobjc-arc",
		"-fmodules",
		"-framework", "Foundation",
		"-framework", "AppKit",
		"-framework", "EventKit",
		"-o", outPath,
		filepath.Join("native", "eventkit_darwin.m"),
	)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("compile eventkit dylib: %v\n%s", err, string(output))
	}

	if otoolPath, lookErr := exec.LookPath("otool"); lookErr == nil {
		otoolOut, otoolErr := exec.Command(otoolPath, "-l", outPath).CombinedOutput()
		if otoolErr != nil {
			t.Fatalf("otool -l failed: %v\n%s", otoolErr, string(otoolOut))
		}
		if !bytes.Contains(otoolOut, []byte("minos 13.5")) {
			t.Fatalf("expected eventkit dylib minos 13.5, got:\n%s", string(otoolOut))
		}
		if !bytes.Contains(otoolOut, []byte("name @loader_path/libxtwork-eventkit.dylib ")) {
			t.Fatalf("expected relative install_name @loader_path/libxtwork-eventkit.dylib, got:\n%s", string(otoolOut))
		}
		otoolLines := bytes.SplitN(otoolOut, []byte("\n"), 2)
		otoolBody := otoolOut
		if len(otoolLines) == 2 {
			otoolBody = otoolLines[1]
		}
		if bytes.Contains(otoolBody, []byte(absRoot)) || bytes.Contains(otoolBody, []byte("/Users/")) {
			t.Fatalf("eventkit dylib leaked local build path in load commands:\n%s", string(otoolBody))
		}
	}

	driver, err := openDarwinEventKitDriver(outPath)
	if err != nil {
		t.Fatalf("openDarwinEventKitDriver: %v", err)
	}
	defer driver.Close()

	raw, err := driver.Command("authorizationStatus", "calendar", "{}")
	if err != nil {
		t.Fatalf("driver.Command: %v", err)
	}
	var envelope struct {
		OK     bool `json:"ok"`
		Result struct {
			Entity string `json:"entity"`
			Status string `json:"status"`
		} `json:"result"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		t.Fatalf("unmarshal envelope (%s): %v", string(raw), err)
	}
	if !envelope.OK || envelope.Result.Entity != "calendar" || envelope.Result.Status == "" {
		t.Fatalf("unexpected EventKit status envelope: %s", string(raw))
	}

	removeRaw, err := driver.Command("remove", "calendar", `{"targetId":"missing-cal"}`)
	if err != nil {
		t.Fatalf("remove with missing target failed: %v", err)
	}
	if !bytes.Contains(removeRaw, []byte(`"ok":false`)) {
		t.Fatalf("expected ok:false for missing target remove, got %s", string(removeRaw))
	}

	cfg := config{
		dataDir:       t.TempDir(),
		brandFile:     filepath.Join(t.TempDir(), "brand.json"),
		eventKitURL:   "http://127.0.0.1:43210",
		eventKitToken: "secret-eventkit-token",
	}
	for _, kv := range cfg.backendEnvironment() {
		if bytes.HasPrefix([]byte(kv), []byte("XTWORK_SHELL_EVENTKIT_TOKEN=")) ||
			bytes.HasPrefix([]byte(kv), []byte("XTWORK_SHELL_EVENTKIT_URL=")) {
			t.Fatalf("backendEnvironment leaked EventKit credential: %s", kv)
		}
	}
	pipeCmd := exec.Command("true")
	release := attachEventKitBootstrap(pipeCmd, cfg)
	defer release()
	if len(pipeCmd.ExtraFiles) != 1 {
		t.Fatalf("expected 1 ExtraFile for EventKit bootstrap, got %d", len(pipeCmd.ExtraFiles))
	}
	buf := make([]byte, 512)
	n, readErr := pipeCmd.ExtraFiles[0].Read(buf)
	if readErr != nil || n == 0 {
		t.Fatalf("failed reading EventKit bootstrap pipe: n=%d err=%v", n, readErr)
	}
	if !bytes.Contains(buf[:n], []byte("secret-eventkit-token")) {
		t.Fatalf("expected bootstrap pipe to contain token, got %s", string(buf[:n]))
	}
}

func TestDarwinEventKitDriverCloseWaitsAndBlocksRegistration(t *testing.T) {
	loadStarted := make(chan struct{})
	releaseLoad := make(chan struct{})
	var registerCalls atomic.Int32

	driver := &darwinEventKitDriver{
		loader: func(string) (darwinEventKitFuncs, error) {
			close(loadStarted)
			<-releaseLoad
			return darwinEventKitFuncs{
				handle: 1,
				subscribeChangesFn: func(cb uintptr) int32 {
					if cb != 0 {
						registerCalls.Add(1)
					}
					return 1
				},
			}, nil
		},
	}

	subErrCh := make(chan error, 1)
	go func() {
		subErrCh <- driver.SubscribeChanges(func() {})
	}()

	select {
	case <-loadStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for loader to start")
	}

	closeDone := make(chan struct{})
	go func() {
		driver.Close()
		close(closeDone)
	}()

	select {
	case <-closeDone:
		t.Fatal("Close returned before in-flight SubscribeChanges finished")
	case <-time.After(25 * time.Millisecond):
	}

	close(releaseLoad)

	select {
	case <-closeDone:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for Close")
	}

	if err := <-subErrCh; err == nil {
		t.Fatal("expected SubscribeChanges to fail after Close began")
	}
	if got := registerCalls.Load(); got != 0 {
		t.Fatalf("expected 0 callbacks registered after Close began, got %d", got)
	}
	if err := driver.SubscribeChanges(func() {}); err == nil {
		t.Fatal("expected SubscribeChanges after Close to return error")
	}
	if got := registerCalls.Load(); got != 0 {
		t.Fatalf("expected 0 callbacks registered after Close, got %d", got)
	}
}

func TestDarwinEventKitBridgeRapidStartAndImmediateClose(t *testing.T) {
	for range 100 {
		var mu sync.Mutex
		var activeCB uintptr
		var closedAfterBegin atomic.Bool
		var registeredAfterClose atomic.Bool

		driver := &darwinEventKitDriver{
			loader: func(string) (darwinEventKitFuncs, error) {
				return darwinEventKitFuncs{
					handle: 1,
					subscribeChangesFn: func(cb uintptr) int32 {
						mu.Lock()
						defer mu.Unlock()
						if cb != 0 && closedAfterBegin.Load() {
							registeredAfterClose.Store(true)
						}
						activeCB = cb
						return 1
					},
				}, nil
			},
		}

		bridge, err := startEventKitBridge(context.Background(), driver)
		if err != nil {
			t.Fatalf("startEventKitBridge: %v", err)
		}

		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			bridge.attachBackend(&backend{origin: "http://127.0.0.1:1"})
		}()
		go func() {
			defer wg.Done()
			bridge.stop()
			closedAfterBegin.Store(true)
		}()
		wg.Wait()
		bridge.stop()

		mu.Lock()
		finalCB := activeCB
		mu.Unlock()
		if finalCB != 0 {
			t.Fatalf("expected callback unregistered after stop, got %#x", finalCB)
		}
		if registeredAfterClose.Load() {
			t.Fatal("callback was registered after stop completed")
		}
		eventKitCallbackMu.RLock()
		fn := eventKitCallbackFn
		eventKitCallbackMu.RUnlock()
		if fn != nil {
			t.Fatal("expected global eventKitCallbackFn to be nil after Close")
		}
	}
}
