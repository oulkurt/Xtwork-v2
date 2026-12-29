package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/oulkurt/Xtwork-v2/plugin-host/internal/protocol"
)

func TestAuditStoreFirstWriteCompactionPreservesNewRecord(t *testing.T) {
	dir := t.TempDir()
	auditPath := filepath.Join(dir, "audit.jsonl")

	file, err := os.OpenFile(auditPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	padding := strings.Repeat("x", 1024)
	writtenBytes := 0
	for i := 0; writtenBytes < maxAuditFileSize+4096; i++ {
		line, marshalErr := json.Marshal(auditRecord{
			TS:       fmt.Sprintf("2026-01-01T00:00:%02dZ", i%60),
			PluginID: "seed-plugin",
			Kind:     "tool",
			Name:     fmt.Sprintf("seed_%d", i),
			OK:       true,
			Summary:  padding,
		})
		if marshalErr != nil {
			_ = file.Close()
			t.Fatal(marshalErr)
		}
		n, writeErr := file.Write(append(line, '\n'))
		if writeErr != nil {
			_ = file.Close()
			t.Fatal(writeErr)
		}
		writtenBytes += n
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}

	store, err := newAuditStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	store.record(auditRecord{
		TS:       "2026-12-29T12:00:00Z",
		PluginID: "fresh-plugin",
		Kind:     "tool",
		Name:     "first_write_on_compact",
		OK:       true,
		Summary:  "must-survive",
	})

	fresh, err := store.query("fresh-plugin", 10)
	if err != nil {
		t.Fatalf("store.query returned error: %v", err)
	}
	if len(fresh) != 1 || fresh[0].Name != "first_write_on_compact" || fresh[0].Summary != "must-survive" {
		t.Fatalf("expected newly appended record in memory after compaction, got %+v", fresh)
	}

	latest, err := store.query("", 5)
	if err != nil {
		t.Fatalf("store.query all returned error: %v", err)
	}
	if len(latest) == 0 || latest[0].PluginID != "fresh-plugin" || latest[0].Name != "first_write_on_compact" {
		t.Fatalf("expected newest record first, got %+v", latest)
	}

	reopened, err := newAuditStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	persisted, err := reopened.query("fresh-plugin", 10)
	if err != nil {
		t.Fatalf("reopened.query returned error: %v", err)
	}
	if len(persisted) != 1 || persisted[0].Name != "first_write_on_compact" {
		t.Fatalf("expected newly appended record persisted once on disk, got %+v", persisted)
	}
}

func TestAuditStoreQueryPropagatesReadError(t *testing.T) {
	dir := t.TempDir()
	emptyStore, err := newAuditStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	emptyRecords, err := emptyStore.query("", 10)
	if err != nil {
		t.Fatalf("missing audit file should not fail query: %v", err)
	}
	if len(emptyRecords) != 0 {
		t.Fatalf("expected empty records for missing audit file, got %+v", emptyRecords)
	}

	badDir := t.TempDir()
	if err := os.Mkdir(filepath.Join(badDir, "audit.jsonl"), 0o700); err != nil {
		t.Fatal(err)
	}
	badStore, err := newAuditStore(badDir)
	if err != nil {
		t.Fatal(err)
	}
	if recs, err := badStore.query("", 10); err == nil || recs != nil {
		t.Fatalf("expected read error from query on directory audit.jsonl, got recs=%+v err=%v", recs, err)
	}

	oversizeDir := t.TempDir()
	oversizeLine := strings.Repeat("a", 300*1024) + "\n"
	if err := os.WriteFile(filepath.Join(oversizeDir, "audit.jsonl"), []byte(oversizeLine), 0o600); err != nil {
		t.Fatal(err)
	}
	oversizeStore, err := newAuditStore(oversizeDir)
	if err != nil {
		t.Fatal(err)
	}
	if recs, err := oversizeStore.query("", 10); err == nil || recs != nil {
		t.Fatalf("expected scanner error from query on oversized line, got recs=%+v err=%v", recs, err)
	}

	pluginsDir := t.TempDir()
	h, err := newHost(pluginsDir, badDir, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	defer h.close()
	resp := h.dispatch(t.Context(), request{
		ID:     1,
		Method: "plugins.audit",
		Params: json.RawMessage(`{"limit":10}`),
	})
	if resp.Error == nil || resp.Error.Code != protocol.CodeInternalError {
		t.Fatalf("expected internal_error from plugins.audit on read failure, got %+v", resp)
	}
	if resp.Result != nil {
		t.Fatalf("expected nil result on plugins.audit read failure, got %+v", resp.Result)
	}
}
