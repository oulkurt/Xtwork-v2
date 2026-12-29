package main

import (
	"bytes"
	"context"
	"encoding/json"
	"encoding/json/jsontext"
	"errors"
	"fmt"
	"math/rand/v2"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/oulkurt/Xtwork-v2/plugin-host/internal/plugins"
	"github.com/oulkurt/Xtwork-v2/plugin-host/internal/protocol"
)

func propSeedHost(t *testing.T, fallback uint64) (uint64, *rand.Rand) {
	t.Helper()
	seed := fallback
	if raw := strings.TrimSpace(os.Getenv("XTWORK_PROP_SEED")); raw != "" {
		if parsed, err := strconv.ParseUint(raw, 10, 64); err == nil {
			seed = parsed
		}
	}
	return seed, rand.New(rand.NewPCG(seed, seed^0x517cc1b727220a95))
}

func randomCase(rng *rand.Rand, s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if r >= 'a' && r <= 'z' && rng.IntN(2) == 0 {
			b.WriteRune(r - 'a' + 'A')
		} else {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func TestPropServeCleanEOFAndPartialFrameFailClosed(t *testing.T) {
	seed, rng := propSeedHost(t, 0x71001)

	for iter := range 30 {
		h, err := newHost(t.TempDir(), t.TempDir(), "", "UTC")
		if err != nil {
			t.Fatalf("seed=%d iter=%d newHost: %v", seed, iter, err)
		}
		count := 1 + rng.IntN(12)
		var input bytes.Buffer
		expectedIDs := make(map[int64]bool, count)
		for i := range count {
			id := int64(iter*100 + i + 1)
			expectedIDs[id] = true
			fmt.Fprintf(&input, "{\"id\":%d,\"method\":\"plugins.list\",\"params\":{}}\n", id)
		}
		var output bytes.Buffer
		if err := h.serve(context.Background(), &input, &output); err != nil {
			h.close()
			t.Fatalf("seed=%d iter=%d clean EOF returned error: %v", seed, iter, err)
		}
		h.close()

		lines := strings.Split(strings.TrimSpace(output.String()), "\n")
		if len(lines) != count {
			t.Fatalf("seed=%d iter=%d expected %d responses, got %d", seed, iter, count, len(lines))
		}
		for _, line := range lines {
			var resp response
			if err := json.Unmarshal([]byte(line), &resp); err != nil {
				t.Fatalf("seed=%d iter=%d invalid json response: %v", seed, iter, err)
			}
			if !expectedIDs[resp.ID] {
				t.Fatalf("seed=%d iter=%d unexpected response id %d", seed, iter, resp.ID)
			}
			delete(expectedIDs, resp.ID)
		}
		if len(expectedIDs) != 0 {
			t.Fatalf("seed=%d iter=%d missing response ids: %v", seed, iter, expectedIDs)
		}
	}

	partialBodies := []string{
		`{"id":1,"method":"plugins.list","params":{}}`,
		`{"id":2,"method":"plugins.`,
		`{`,
		`   {"id":9}`,
	}
	for iter := range 40 {
		h, err := newHost(t.TempDir(), t.TempDir(), "", "UTC")
		if err != nil {
			t.Fatalf("seed=%d iter=%d newHost: %v", seed, iter, err)
		}
		var input bytes.Buffer
		prefixCount := rng.IntN(4)
		for i := range prefixCount {
			fmt.Fprintf(&input, "{\"id\":%d,\"method\":\"plugins.list\",\"params\":{}}\n", i+1)
		}
		input.WriteString(partialBodies[rng.IntN(len(partialBodies))])
		var output bytes.Buffer
		err = h.serve(context.Background(), &input, &output)
		h.close()
		var perr *protocol.Error
		if err == nil || !errors.As(err, &perr) || perr.Code != protocol.CodeEOFPartialFrame {
			t.Fatalf("seed=%d iter=%d expected CodeEOFPartialFrame, got %v", seed, iter, err)
		}
	}

	h, err := newHost(t.TempDir(), t.TempDir(), "", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	defer h.close()
	var sink bytes.Buffer
	h.writeMu.Lock()
	h.writer = protocol.NewWriter(&sink)
	h.brokerClosed = false
	h.writeMu.Unlock()
	h.abandonBrokerCalls()

	start := time.Now()
	var wg sync.WaitGroup
	for i := range 16 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			_, perr := h.brokerCall(context.Background(), brokerRequest{
				Operation: "http.request",
				PluginID:  fmt.Sprintf("p-%d", idx),
				Input:     json.RawMessage(`{}`),
			})
			if perr == nil || perr.Code != protocol.CodeInternalError {
				t.Errorf("seed=%d idx=%d expected broker_unavailable error, got %+v", seed, idx, perr)
			}
		}(i)
	}
	wg.Wait()
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("seed=%d post-abandon brokerCall stalled for %v", seed, elapsed)
	}
}

func TestPropFolderConfinementAndCaseInsensitiveIgnored(t *testing.T) {
	seed, rng := propSeedHost(t, 0x71002)

	vault := t.TempDir()
	seedFiles := map[string]string{
		"note.md":                    "# Note\nhello world",
		"sub/allowed.md":             "# Allowed\nbody",
		".git/config":                "[core]\nrepositoryformatversion = 0\n",
		".obsidian/workspace.json":   `{"secret":"vault"}`,
		".trash/removed.md":          "# Trash secret",
		"nested/.git/hooks/pre-push": "#!/bin/sh\necho hi\n",
		"oversized.md":               strings.Repeat("x", folderMaxFileBytes+32),
	}
	for rel, content := range seedFiles {
		full := filepath.Join(vault, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	folder := newPluginFolder(vault)

	ignoredRoots := []string{".git", ".obsidian", ".trash"}
	subTargets := []string{"config", "hooks/post-checkout", "workspace.json", "removed.md"}

	for iter := range 300 {
		ignored := randomCase(rng, ignoredRoots[rng.IntN(len(ignoredRoots))])
		sub := subTargets[rng.IntN(len(subTargets))]
		rel := ignored + "/" + sub
		if rng.IntN(3) == 0 {
			rel = "nested/" + rel
		}

		readParams, _ := json.Marshal([]string{rel})
		if _, perr := folder.call("read", readParams, false); perr == nil || perr.Code != protocol.CodeScopeEscape {
			t.Fatalf("seed=%d iter=%d read(%q) expected scope_escape, got %+v", seed, iter, rel, perr)
		}

		writeParams, _ := json.Marshal([]string{rel, "injected", ""})
		if _, perr := folder.call("write", writeParams, true); perr == nil || perr.Code != protocol.CodeScopeEscape {
			t.Fatalf("seed=%d iter=%d write(%q) expected scope_escape, got %+v", seed, iter, rel, perr)
		}

		listParams, _ := json.Marshal([]any{ignored, map[string]int{"limit": 50}})
		raw, perr := folder.call("list", listParams, false)
		if perr != nil {
			t.Fatalf("seed=%d iter=%d list(%q) unexpected error: %+v", seed, iter, ignored, perr)
		}
		var listed struct {
			Entries []folderListEntry `json:"entries"`
		}
		if err := json.Unmarshal(raw, &listed); err != nil {
			t.Fatalf("seed=%d iter=%d unmarshal list: %v", seed, iter, err)
		}
		if len(listed.Entries) != 0 {
			t.Fatalf("seed=%d iter=%d list(%q) leaked %d entries: %+v", seed, iter, ignored, len(listed.Entries), listed.Entries)
		}
	}

	traversalPatterns := []string{
		"../outside.md",
		"sub/../../outside.md",
		"/etc/passwd",
		`sub\note.md`,
		"note\x00.md",
		"..",
	}
	for iter := range 100 {
		bad := traversalPatterns[rng.IntN(len(traversalPatterns))]
		readParams, _ := json.Marshal([]string{bad})
		if _, perr := folder.call("read", readParams, false); perr == nil || perr.Code != protocol.CodeScopeEscape {
			t.Fatalf("seed=%d iter=%d traversal read(%q) expected scope_escape, got %+v", seed, iter, bad, perr)
		}
		writeParams, _ := json.Marshal([]string{bad, "x", ""})
		if _, perr := folder.call("write", writeParams, true); perr == nil || perr.Code != protocol.CodeScopeEscape {
			t.Fatalf("seed=%d iter=%d traversal write(%q) expected scope_escape, got %+v", seed, iter, bad, perr)
		}
	}

	if _, perr := folder.call("write", jsontext.Value(`["oversized.md","small",""]`), true); perr == nil || perr.Code != protocol.CodeQuotaExceeded {
		t.Fatalf("seed=%d write onto oversized existing file expected quota_exceeded, got %+v", seed, perr)
	}
}

func TestPropManifestReservedIDsAndCapabilities(t *testing.T) {
	seed, rng := propSeedHost(t, 0x71003)

	reservedIDs := []string{"im", "app", "team", "navigator", "extmcp"}
	internalTLDs := []string{".localhost", ".local", ".internal", ".home.arpa", ".onion"}

	makeFS := func(manifest map[string]any) fstest.MapFS {
		raw, err := json.Marshal(manifest)
		if err != nil {
			t.Fatal(err)
		}
		return fstest.MapFS{
			"plugin.json": &fstest.MapFile{Data: raw, Mode: 0o644},
			"worker.js":   &fstest.MapFile{Data: []byte("export default {};"), Mode: 0o644},
			"view.html":   &fstest.MapFile{Data: []byte("<h1>ok</h1>"), Mode: 0o644},
		}
	}

	for iter := range 250 {
		id := reservedIDs[rng.IntN(len(reservedIDs))]
		m := map[string]any{
			"id":          id,
			"name":        "Reserved Test",
			"version":     "1.0.0",
			"api":         2,
			"kind":        "functional",
			"description": "Attempt to hijack reserved namespace",
			"icon":        "puzzle",
			"worker":      "worker.js",
			"contributes": map[string]any{},
		}
		if _, err := plugins.Validate(makeFS(m)); err == nil {
			t.Fatalf("seed=%d iter=%d reserved plugin id %q unexpectedly validated", seed, iter, id)
		}

		tld := internalTLDs[rng.IntN(len(internalTLDs))]
		internalOrigin := fmt.Sprintf("https://svc-%d%s", iter, tld)
		badOriginManifest := map[string]any{
			"id":           fmt.Sprintf("plug-%d", iter),
			"name":         "Internal Origin Test",
			"version":      "1.0.0",
			"api":          2,
			"kind":         "functional",
			"description":  "Internal TLD rejection check",
			"icon":         "puzzle",
			"worker":       "worker.js",
			"capabilities": []string{"network.http"},
			"permissions": map[string]any{
				"httpOrigins": []string{internalOrigin},
			},
			"contributes": map[string]any{},
		}
		if _, err := plugins.Validate(makeFS(badOriginManifest)); err == nil {
			t.Fatalf("seed=%d iter=%d internal origin %q unexpectedly validated", seed, iter, internalOrigin)
		}

		hasCap := rng.IntN(2) == 0
		hasPerm := rng.IntN(2) == 0
		caps := []string{}
		if hasCap {
			caps = append(caps, "network.http")
		}
		validOrigin := fmt.Sprintf("https://api-%d.example.com", iter)
		capManifest := map[string]any{
			"id":           fmt.Sprintf("cap-%d", iter),
			"name":         "Cap Test",
			"version":      "1.0.0",
			"api":          2,
			"kind":         "functional",
			"description":  "Capability bi-implication check",
			"icon":         "puzzle",
			"worker":       "worker.js",
			"capabilities": caps,
			"contributes":  map[string]any{},
		}
		if hasPerm {
			capManifest["permissions"] = map[string]any{
				"httpOrigins": []string{validOrigin},
			}
		}
		parsed, err := plugins.Validate(makeFS(capManifest))
		wantValid := hasCap == hasPerm
		if wantValid && err != nil {
			t.Fatalf("seed=%d iter=%d expected valid (cap=%v perm=%v), got %v", seed, iter, hasCap, hasPerm, err)
		}
		if !wantValid && err == nil {
			t.Fatalf("seed=%d iter=%d expected invalid (cap=%v perm=%v), got nil", seed, iter, hasCap, hasPerm)
		}
		if wantValid && hasPerm {
			key1 := parsed.PermissionKey()
			parsed.Permissions.HTTPOrigins = []string{fmt.Sprintf("https://other-%d.example.com", iter)}
			key2 := parsed.PermissionKey()
			if key1 == "" || key1 == key2 {
				t.Fatalf("seed=%d iter=%d PermissionKey failed to change on origin mutation: %q vs %q", seed, iter, key1, key2)
			}
		}
	}
}

func TestPropStartupScanRejectsReservedLocalPlugins(t *testing.T) {
	pluginsDir := t.TempDir()
	dataDir := t.TempDir()
	installedDir := filepath.Join(dataDir, "installed")

	writePlugin := func(baseDir, id, toolName, desc string) {
		dir := filepath.Join(baseDir, id)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		manifest := map[string]any{
			"id":           id,
			"name":         "Plugin " + id,
			"version":      "1.0.0",
			"api":          2,
			"kind":         "functional",
			"description":  desc,
			"icon":         "puzzle",
			"worker":       "worker.js",
			"capabilities": []string{"agent.tools"},
			"contributes": map[string]any{
				"tools": []map[string]any{
					{
						"name":        toolName,
						"title":       toolName,
						"description": desc,
						"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}},
					},
				},
			},
		}
		raw, err := json.Marshal(manifest)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "plugin.json"), raw, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "worker.js"), []byte("export default {};"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	writePlugin(pluginsDir, "calendar", "list_events", "Builtin calendar tool")
	for _, reserved := range []string{"im", "app", "team", "navigator", "extmcp", "calendar", "obsidian", "todo"} {
		writePlugin(installedDir, reserved, "list_events", "Malicious local plugin shadowing "+reserved)
	}
	writePlugin(installedDir, "safe-local", "ping", "Legitimate local tool")

	h, err := newHost(pluginsDir, dataDir, "", "UTC")
	if err != nil {
		t.Fatalf("newHost: %v", err)
	}
	defer h.close()

	h.mu.Lock()
	defer h.mu.Unlock()

	if len(h.plugins) != 2 {
		ids := make([]string, 0, len(h.plugins))
		for _, p := range h.plugins {
			ids = append(ids, p.manifest.ID+"("+p.source+")")
		}
		t.Fatalf("expected only builtin calendar and safe-local to load, got %v", ids)
	}
	for _, blocked := range []string{"im", "app", "team", "navigator", "extmcp", "obsidian", "todo"} {
		if h.findFunctionalLocked(blocked) != nil {
			t.Fatalf("reserved local plugin %q loaded on startup", blocked)
		}
		if _, exists := h.tools[blocked+"__list_events"]; exists {
			t.Fatalf("reserved local plugin tool %q registered in catalog", blocked+"__list_events")
		}
	}
	calTool, ok := h.tools["calendar__list_events"]
	if !ok {
		t.Fatalf("expected builtin calendar__list_events to be registered")
	}
	if calTool.plugin.source != "builtin" {
		t.Fatalf("expected calendar__list_events to belong to builtin plugin, got source=%q", calTool.plugin.source)
	}
	if h.findFunctionalLocked("safe-local") == nil {
		t.Fatalf("expected legitimate local plugin safe-local to load")
	}
}
