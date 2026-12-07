package main

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestExternalURLAllowlist(t *testing.T) {
	allowed := []string{
		"https://example.com",
		"http://127.0.0.1:8080/path",
		"mailto:support@example.com",
	}
	for _, raw := range allowed {
		if err := externalURL(raw); err != nil {
			t.Fatalf("expected %q to be allowed, got %v", raw, err)
		}
	}

	rejected := []string{
		"",
		"file:///etc/passwd",
		"javascript:alert(1)",
		"data:text/html,<h1>x</h1>",
		"xtwork-v2://open",
		"http://",
		"mailto:",
	}
	for _, raw := range rejected {
		if err := externalURL(raw); err == nil {
			t.Fatalf("expected %q to be rejected", raw)
		}
	}
}

func TestBackendEnvironmentDisablesTelemetryAndIsolatesDataDir(t *testing.T) {
	t.Setenv("T3CODE_TELEMETRY_ENABLED", "true")
	dataDir := filepath.Join(t.TempDir(), "Xtwork-v2")
	cfg := config{
		resources: t.TempDir(),
		dataDir:   dataDir,
		brandFile: filepath.Join(t.TempDir(), "brand.json"),
	}
	env := cfg.backendEnvironment()
	if got := envValue(env, "T3CODE_TELEMETRY_ENABLED"); got != "false" {
		t.Fatalf("expected T3CODE_TELEMETRY_ENABLED=false, got %q", got)
	}
	if got := envValue(env, "XTWORK_DATA_DIR"); got != dataDir {
		t.Fatalf("expected XTWORK_DATA_DIR=%q, got %q", dataDir, got)
	}
	if strings.HasSuffix(filepath.Clean(dataDir), ".t3") {
		t.Fatalf("dataDir must not point to ~/.t3: %q", dataDir)
	}
}
