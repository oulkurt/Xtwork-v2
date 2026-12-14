//go:build darwin

package main

import (
	"bytes"
	"encoding/json"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestDarwinEventKitDylibCompilationAndSmoke(t *testing.T) {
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
