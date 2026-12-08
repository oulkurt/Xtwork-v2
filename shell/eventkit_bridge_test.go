package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"os/exec"
	"path/filepath"
	"runtime"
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

func TestDarwinEventKitDylibCompilationAndSmoke(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("darwin only")
	}
	if _, err := exec.LookPath("clang"); err != nil {
		t.Skip("clang not available")
	}
	outPath := filepath.Join(t.TempDir(), "libxtwork-eventkit.dylib")
	cmd := exec.Command(
		"clang",
		"-dynamiclib",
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
