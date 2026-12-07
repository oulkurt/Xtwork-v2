package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/oulkurt/Xtwork-v2/plugin-host/internal/plugins"
)

type functionalFixtureSpec struct {
	ID           string
	Version      string
	Capabilities []string
	Tools        []plugins.Tool
	Views        []plugins.View
	ContextKinds []plugins.ContextKind
	Worker       string
	Extras       map[string]string
}

func writeTypedFunctionalPlugin(t *testing.T, dir string, spec functionalFixtureSpec) {
	t.Helper()
	version := spec.Version
	if version == "" {
		version = "1.0.0"
	}
	caps := spec.Capabilities
	if caps == nil {
		caps = []string{}
	}
	manifest := plugins.Manifest{
		ID:           spec.ID,
		Name:         spec.ID,
		Version:      version,
		API:          2,
		Kind:         "functional",
		Description:  "Fixture plugin " + spec.ID,
		Icon:         "puzzle",
		Worker:       "worker.js",
		Capabilities: caps,
		Contributes: plugins.Contributions{
			Tools:        spec.Tools,
			Views:        spec.Views,
			ContextKinds: spec.ContextKinds,
		},
	}
	raw, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "plugin.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "worker.js"), []byte(spec.Worker), 0o600); err != nil {
		t.Fatal(err)
	}
	for rel, content := range spec.Extras {
		full := filepath.Join(dir, rel)
		if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := plugins.Validate(os.DirFS(dir)); err != nil {
		t.Fatalf("typed fixture %s failed manifest validation: %v", spec.ID, err)
	}
}
