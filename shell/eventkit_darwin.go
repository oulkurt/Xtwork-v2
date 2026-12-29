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

type darwinEventKitFuncs struct {
	handle             uintptr
	execFn             func(command, entity, payload string) int64
	resultLenFn        func(handle int64) int32
	resultCopyFn       func(handle int64, dst *byte, cap int32) int32
	resultFreeFn       func(handle int64)
	openPrivacyFn      func(entity string) int32
	subscribeChangesFn func(cb uintptr) int32
}

type darwinEventKitDriver struct {
	dylibPath string
	loader    func(string) (darwinEventKitFuncs, error)

	loadOnce sync.Once
	loadErr  error
	funcs    darwinEventKitFuncs

	mu          sync.Mutex
	closed      bool
	subscribed  bool
	subscribeWg sync.WaitGroup
	closeOnce   sync.Once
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
	return &darwinEventKitDriver{dylibPath: dylibPath}
}

func openDarwinEventKitDriver(dylibPath string) (*darwinEventKitDriver, error) {
	d := &darwinEventKitDriver{dylibPath: dylibPath}
	if err := d.ensureLoaded(); err != nil {
		return nil, err
	}
	return d, nil
}

func loadDarwinEventKitFuncs(dylibPath string) (darwinEventKitFuncs, error) {
	lib, err := purego.Dlopen(dylibPath, purego.RTLD_LAZY|purego.RTLD_LOCAL)
	if err != nil {
		return darwinEventKitFuncs{}, err
	}
	var funcs darwinEventKitFuncs
	purego.RegisterLibFunc(&funcs.execFn, lib, "xtwork_eventkit_exec")
	purego.RegisterLibFunc(&funcs.resultLenFn, lib, "xtwork_eventkit_result_len")
	purego.RegisterLibFunc(&funcs.resultCopyFn, lib, "xtwork_eventkit_result_copy")
	purego.RegisterLibFunc(&funcs.resultFreeFn, lib, "xtwork_eventkit_result_free")
	purego.RegisterLibFunc(&funcs.openPrivacyFn, lib, "xtwork_eventkit_open_privacy_settings")
	purego.RegisterLibFunc(&funcs.subscribeChangesFn, lib, "xtwork_eventkit_subscribe_changes")
	funcs.handle = lib
	return funcs, nil
}

func (d *darwinEventKitDriver) ensureLoaded() error {
	if d == nil {
		return errors.New("eventkit driver unavailable")
	}
	d.loadOnce.Do(func() {
		loader := d.loader
		if loader == nil {
			loader = loadDarwinEventKitFuncs
		}
		funcs, err := loader(d.dylibPath)
		if err != nil {
			d.loadErr = err
			return
		}
		d.funcs = funcs
	})
	return d.loadErr
}

func (d *darwinEventKitDriver) Supported() bool {
	if d == nil {
		return false
	}
	return d.dylibPath != "" || d.loader != nil
}

func (d *darwinEventKitDriver) Command(action, entity, payloadJSON string) ([]byte, error) {
	if d == nil {
		return nil, errors.New("eventkit driver unavailable")
	}
	d.mu.Lock()
	if d.closed {
		d.mu.Unlock()
		return nil, errors.New("eventkit driver closed")
	}
	d.mu.Unlock()
	if err := d.ensureLoaded(); err != nil || d.funcs.handle == 0 || d.funcs.execFn == nil || d.funcs.resultLenFn == nil || d.funcs.resultCopyFn == nil || d.funcs.resultFreeFn == nil {
		return nil, errors.New("eventkit driver unavailable")
	}
	resHandle := d.funcs.execFn(action, entity, payloadJSON)
	defer d.funcs.resultFreeFn(resHandle)
	length := d.funcs.resultLenFn(resHandle)
	if length <= 0 {
		return []byte(`{"ok":false,"error":"empty EventKit response"}`), nil
	}
	buf := make([]byte, length)
	copied := d.funcs.resultCopyFn(resHandle, &buf[0], length)
	return buf[:copied], nil
}

func (d *darwinEventKitDriver) OpenPrivacySettings(entity string) bool {
	if d == nil {
		return false
	}
	d.mu.Lock()
	if d.closed {
		d.mu.Unlock()
		return false
	}
	d.mu.Unlock()
	if err := d.ensureLoaded(); err != nil || d.funcs.handle == 0 || d.funcs.openPrivacyFn == nil {
		return false
	}
	return d.funcs.openPrivacyFn(entity) == 1
}

func (d *darwinEventKitDriver) SubscribeChanges(onChange func()) error {
	if d == nil {
		return errors.New("eventkit driver unavailable")
	}
	d.mu.Lock()
	if d.closed {
		d.mu.Unlock()
		return errors.New("eventkit driver closed")
	}
	d.subscribeWg.Add(1)
	d.mu.Unlock()
	defer d.subscribeWg.Done()

	if err := d.ensureLoaded(); err != nil || d.funcs.handle == 0 || d.funcs.subscribeChangesFn == nil {
		return errors.New("eventkit driver unavailable")
	}

	d.mu.Lock()
	defer d.mu.Unlock()
	if d.closed {
		return errors.New("eventkit driver closed")
	}
	eventKitCallbackMu.Lock()
	eventKitCallbackFn = onChange
	eventKitCallbackMu.Unlock()
	d.funcs.subscribeChangesFn(getEventKitCallbackPtr())
	d.subscribed = true
	return nil
}

func (d *darwinEventKitDriver) beginClose() {
	if d == nil {
		return
	}
	d.mu.Lock()
	d.closed = true
	d.mu.Unlock()
}

func (d *darwinEventKitDriver) Close() {
	if d == nil {
		return
	}
	d.closeOnce.Do(func() {
		d.beginClose()
		d.subscribeWg.Wait()

		d.mu.Lock()
		subscribed := d.subscribed
		d.subscribed = false
		var unsubscribeFn func(uintptr) int32
		if subscribed {
			unsubscribeFn = d.funcs.subscribeChangesFn
		}
		d.mu.Unlock()

		eventKitCallbackMu.Lock()
		eventKitCallbackFn = nil
		eventKitCallbackMu.Unlock()
		if unsubscribeFn != nil {
			unsubscribeFn(0)
		}
	})
}
