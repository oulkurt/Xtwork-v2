package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type fakeEventKitDriver struct {
	supported bool
	onChange  func()
	lastOpen  string
}

func (f *fakeEventKitDriver) Supported() bool { return f.supported }

func (f *fakeEventKitDriver) Command(action, entity, payloadJSON string) ([]byte, error) {
	return json.Marshal(map[string]any{
		"ok": true,
		"result": map[string]any{
			"action":  action,
			"entity":  entity,
			"payload": payloadJSON,
			"status":  "full-access",
		},
	})
}

func (f *fakeEventKitDriver) OpenPrivacySettings(entity string) bool {
	f.lastOpen = entity
	return true
}

func (f *fakeEventKitDriver) SubscribeChanges(onChange func()) error {
	f.onChange = onChange
	return nil
}

func (f *fakeEventKitDriver) Close() {}

func TestEventKitBridgeAuthAndRoutes(t *testing.T) {
	driver := &fakeEventKitDriver{supported: true}
	bridge, err := startEventKitBridge(context.Background(), driver)
	if err != nil {
		t.Fatalf("startEventKitBridge: %v", err)
	}
	defer bridge.stop()

	res, err := http.Post(bridge.origin+"/eventkit/command", "application/json", bytes.NewBufferString(`{"action":"authorizationStatus","entity":"calendar"}`))
	if err != nil {
		t.Fatalf("unauthorized request failed: %v", err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without bearer token, got %d", res.StatusCode)
	}

	req, _ := http.NewRequest(http.MethodPost, bridge.origin+"/eventkit/command", bytes.NewBufferString(`{"action":"authorizationStatus","entity":"calendar","payload":{}}`))
	req.Header.Set("Authorization", "Bearer "+bridge.token)
	req.Header.Set("Content-Type", "application/json")
	res, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("authorized command failed: %v", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", res.StatusCode)
	}
	var body struct {
		OK     bool           `json:"ok"`
		Result map[string]any `json:"result"`
	}
	if err := json.NewDecoder(res.Body).Decode(&body); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if !body.OK || body.Result["status"] != "full-access" {
		t.Fatalf("unexpected response: %+v", body)
	}

	privacyReq, _ := http.NewRequest(http.MethodPost, bridge.origin+"/eventkit/open-privacy-settings", bytes.NewBufferString(`{"entity":"calendar"}`))
	privacyReq.Header.Set("Authorization", "Bearer "+bridge.token)
	privacyReq.Header.Set("Content-Type", "application/json")
	privacyRes, err := http.DefaultClient.Do(privacyReq)
	if err != nil {
		t.Fatalf("privacy request failed: %v", err)
	}
	_ = privacyRes.Body.Close()
	if privacyRes.StatusCode != http.StatusOK || driver.lastOpen != "calendar" {
		t.Fatalf("unexpected privacy response status=%d lastOpen=%q", privacyRes.StatusCode, driver.lastOpen)
	}
}

type blockingEventKitDriver struct {
	subscribeStarted    chan struct{}
	releaseSubscribe    chan struct{}
	startOnce           sync.Once
	closed              atomic.Bool
	subscribeAfterClose atomic.Bool
	closeBeforeSubDone  atomic.Bool
	subscribeDone       atomic.Bool
	subscribeCalls      atomic.Int32
	closeCalls          atomic.Int32
}

func (d *blockingEventKitDriver) Supported() bool { return true }

func (d *blockingEventKitDriver) Command(string, string, string) ([]byte, error) {
	return []byte(`{"ok":true,"result":{}}`), nil
}

func (d *blockingEventKitDriver) OpenPrivacySettings(string) bool { return true }

func (d *blockingEventKitDriver) SubscribeChanges(func()) error {
	if d.closed.Load() {
		d.subscribeAfterClose.Store(true)
	}
	d.subscribeCalls.Add(1)
	if d.subscribeStarted != nil {
		d.startOnce.Do(func() { close(d.subscribeStarted) })
	}
	if d.releaseSubscribe != nil {
		<-d.releaseSubscribe
	}
	d.subscribeDone.Store(true)
	return nil
}

func (d *blockingEventKitDriver) Close() {
	d.closeCalls.Add(1)
	if d.subscribeCalls.Load() > 0 && !d.subscribeDone.Load() {
		d.closeBeforeSubDone.Store(true)
	}
	d.closed.Store(true)
}

func TestEventKitBridgeStopWaitsForInFlightSubscribe(t *testing.T) {
	driver := &blockingEventKitDriver{
		subscribeStarted: make(chan struct{}),
		releaseSubscribe: make(chan struct{}),
	}
	bridge, err := startEventKitBridge(context.Background(), driver)
	if err != nil {
		t.Fatalf("startEventKitBridge: %v", err)
	}
	bridge.attachBackend(&backend{origin: "http://127.0.0.1:1"})

	select {
	case <-driver.subscribeStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for SubscribeChanges to start")
	}

	stopDone := make(chan struct{})
	go func() {
		bridge.stop()
		close(stopDone)
	}()

	select {
	case <-stopDone:
		t.Fatal("bridge.stop returned before in-flight SubscribeChanges finished")
	case <-time.After(25 * time.Millisecond):
	}

	if driver.closeCalls.Load() != 0 {
		t.Fatalf("driver.Close called before in-flight SubscribeChanges finished")
	}

	close(driver.releaseSubscribe)

	select {
	case <-stopDone:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for bridge.stop to finish")
	}

	if driver.closeBeforeSubDone.Load() {
		t.Fatal("driver.Close ran before SubscribeChanges finished")
	}
	if driver.subscribeAfterClose.Load() {
		t.Fatal("SubscribeChanges ran after driver.Close")
	}

	bridge.attachBackend(&backend{origin: "http://127.0.0.1:2"})
	if got := driver.subscribeCalls.Load(); got != 1 {
		t.Fatalf("expected exactly 1 SubscribeChanges call, got %d", got)
	}
}

func TestEventKitBridgeRapidStartAttachAndStop(t *testing.T) {
	for range 50 {
		driver := &blockingEventKitDriver{}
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
		}()
		wg.Wait()
		bridge.stop()
		if driver.subscribeAfterClose.Load() {
			t.Fatal("SubscribeChanges called after Close")
		}
		if driver.closeBeforeSubDone.Load() {
			t.Fatal("Close ran while SubscribeChanges was still in flight")
		}
	}
}
