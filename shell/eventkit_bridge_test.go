package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"testing"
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
