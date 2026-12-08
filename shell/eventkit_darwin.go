//go:build darwin

package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sync"

	"github.com/ebitengine/purego"
)

func attachEventKitBootstrap(cmd *exec.Cmd, cfg config) func() {
	if cfg.eventKitURL == "" || cfg.eventKitToken == "" {
		return func() {}
	}
	r, w, err := os.Pipe()
	if err != nil {
		return func() {}
	}
	payload, err := json.Marshal(struct {
		URL   string `json:"url"`
		Token string `json:"token"`
	}{
		URL:   cfg.eventKitURL,
		Token: cfg.eventKitToken,
	})
	if err != nil {
		_ = r.Close()
		_ = w.Close()
		return func() {}
	}
	_, writeErr := w.Write(payload)
	_ = w.Close()
	if writeErr != nil {
		_ = r.Close()
		return func() {}
	}
	fd := 3 + len(cmd.ExtraFiles)
	cmd.ExtraFiles = append(cmd.ExtraFiles, r)
	cmd.Env = append(cmd.Env, fmt.Sprintf("XTWORK_SHELL_EVENTKIT_FD=%d", fd))
	return func() { _ = r.Close() }
}

var (
	eventKitCallbackMu sync.RWMutex
	eventKitCallbackFn func()
	eventKitCallbackID uintptr
	eventKitOnce       sync.Once
)

func getEventKitCallbackPtr() uintptr {
	eventKitOnce.Do(func() {
		eventKitCallbackID = purego.NewCallback(func() uintptr {
			eventKitCallbackMu.RLock()
			fn := eventKitCallbackFn
			eventKitCallbackMu.RUnlock()
			if fn != nil {
				fn()
			}
			return 0
		})
	})
	return eventKitCallbackID
}

type darwinEventKitDriver struct {
	handle              uintptr
	execFn              func(command, entity, payload string) int64
	resultLenFn         func(handle int64) int32
	resultCopyFn        func(handle int64, dst *byte, cap int32) int32
	resultFreeFn        func(handle int64)
	openPrivacyFn       func(entity string) int32
	subscribeChangesFn  func(cb uintptr) int32
}

func loadNativeEventKitDriver(resourcesDir string) eventKitDriver {
	dylibPath := os.Getenv("XTWORK_EVENTKIT_DYLIB")
	if dylibPath == "" && resourcesDir != "" {
		dylibPath = filepath.Join(resourcesDir, "eventkit", "libxtwork-eventkit.dylib")
	}
	if dylibPath == "" {
		return nil
	}
	if _, err := os.Stat(dylibPath); err != nil {
		return nil
	}
	driver, err := openDarwinEventKitDriver(dylibPath)
	if err != nil {
		return nil
	}
	return driver
}

func openDarwinEventKitDriver(dylibPath string) (*darwinEventKitDriver, error) {
	lib, err := purego.Dlopen(dylibPath, purego.RTLD_NOW|purego.RTLD_LOCAL)
	if err != nil {
		return nil, err
	}
	d := &darwinEventKitDriver{handle: lib}
	purego.RegisterLibFunc(&d.execFn, lib, "xtwork_eventkit_exec")
	purego.RegisterLibFunc(&d.resultLenFn, lib, "xtwork_eventkit_result_len")
	purego.RegisterLibFunc(&d.resultCopyFn, lib, "xtwork_eventkit_result_copy")
	purego.RegisterLibFunc(&d.resultFreeFn, lib, "xtwork_eventkit_result_free")
	purego.RegisterLibFunc(&d.openPrivacyFn, lib, "xtwork_eventkit_open_privacy_settings")
	purego.RegisterLibFunc(&d.subscribeChangesFn, lib, "xtwork_eventkit_subscribe_changes")
	return d, nil
}

func (d *darwinEventKitDriver) Supported() bool {
	return d != nil && d.handle != 0
}

func (d *darwinEventKitDriver) Command(action, entity, payloadJSON string) ([]byte, error) {
	if !d.Supported() {
		return nil, errors.New("eventkit driver unavailable")
	}
	resHandle := d.execFn(action, entity, payloadJSON)
	defer d.resultFreeFn(resHandle)
	length := d.resultLenFn(resHandle)
	if length <= 0 {
		return []byte(`{"ok":false,"error":"empty EventKit response"}`), nil
	}
	buf := make([]byte, length)
	copied := d.resultCopyFn(resHandle, &buf[0], length)
	return buf[:copied], nil
}

func (d *darwinEventKitDriver) OpenPrivacySettings(entity string) bool {
	if !d.Supported() {
		return false
	}
	return d.openPrivacyFn(entity) == 1
}

func (d *darwinEventKitDriver) SubscribeChanges(onChange func()) error {
	if !d.Supported() {
		return errors.New("eventkit driver unavailable")
	}
	eventKitCallbackMu.Lock()
	eventKitCallbackFn = onChange
	eventKitCallbackMu.Unlock()
	d.subscribeChangesFn(getEventKitCallbackPtr())
	return nil
}

func (d *darwinEventKitDriver) Close() {
	if !d.Supported() {
		return
	}
	eventKitCallbackMu.Lock()
	eventKitCallbackFn = nil
	eventKitCallbackMu.Unlock()
	d.subscribeChangesFn(0)
}
