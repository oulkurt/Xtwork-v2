package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"encoding/json/jsontext"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/oulkurt/Xtwork-v2/plugin-host/internal/protocol"
)

func TestFolderOperationsAndSymlinkTraversalProtection(t *testing.T) {
	outside := t.TempDir()
	secretFile := filepath.Join(outside, "secret.md")
	if err := os.WriteFile(secretFile, []byte("top secret"), 0o600); err != nil {
		t.Fatal(err)
	}

	vault := t.TempDir()
	for rel, content := range map[string]string{
		"note.md":               "# Weekly Plan\nReview quarterly roadmap.",
		"sub/deep.md":           "# Deep Note\nContains roadmap details.",
		".git/HEAD":             "ref: refs/heads/main",
		".obsidian/config.json": "{}",
		".trash/deleted.md":     "# Deleted roadmap",
		"binary.bin":            string([]byte{0xff, 0xfe, 0x00}),
		"oversized.md":          strings.Repeat("a", folderMaxFileBytes+10),
	} {
		full := filepath.Join(vault, rel)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	if err := os.Symlink(secretFile, filepath.Join(vault, "escape.md")); err != nil {
		t.Skipf("symlink creation unsupported: %v", err)
	}
	if err := os.Symlink(outside, filepath.Join(vault, "escape-dir")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(vault, "note.md"), filepath.Join(vault, "internal-link.md")); err != nil {
		t.Fatal(err)
	}

	folder := newPluginFolder("")
	raw, perr := folder.call("status", jsontext.Value(`[]`), false)
	if perr != nil {
		t.Fatal(perr)
	}
	var st struct {
		Connected bool   `json:"connected"`
		Path      string `json:"path"`
	}
	if err := json.Unmarshal(raw, &st); err != nil || st.Connected {
		t.Fatalf("expected disconnected status, got %s (%v)", string(raw), err)
	}
	if _, perr := folder.call("list", jsontext.Value(`[]`), false); perr == nil || perr.Code != protocol.CodeFolderNotSelected {
		t.Fatalf("expected folder_not_selected, got %+v", perr)
	}

	folder.setPath(vault)
	raw, perr = folder.call("status", jsontext.Value(`[]`), false)
	if perr != nil {
		t.Fatal(perr)
	}
	if err := json.Unmarshal(raw, &st); err != nil || !st.Connected || st.Path != vault {
		t.Fatalf("expected connected status, got %s", string(raw))
	}

	raw, perr = folder.call("list", jsontext.Value(`[]`), false)
	if perr != nil {
		t.Fatal(perr)
	}
	var listed struct {
		Entries []folderListEntry `json:"entries"`
	}
	if err := json.Unmarshal(raw, &listed); err != nil {
		t.Fatal(err)
	}
	for _, entry := range listed.Entries {
		if strings.HasPrefix(entry.Path, ".git") || strings.HasPrefix(entry.Path, ".obsidian") || strings.HasPrefix(entry.Path, ".trash") || strings.Contains(entry.Path, "escape") || entry.Path == "internal-link.md" {
			t.Fatalf("list leaked ignored or symlink entry: %+v", entry)
		}
	}

	for _, bad := range []string{"/etc/passwd", "../outside.md", "sub/../../outside.md", `sub\deep.md`, "escape.md", "escape-dir/secret.md", "internal-link.md"} {
		params, _ := json.Marshal([]string{bad})
		if _, perr := folder.call("read", params, false); perr == nil || perr.Code != protocol.CodeScopeEscape {
			t.Fatalf("read(%q) expected scope_escape, got %+v", bad, perr)
		}
		writeParams, _ := json.Marshal([]string{bad, "x", ""})
		if _, perr := folder.call("write", writeParams, true); perr == nil || perr.Code != protocol.CodeScopeEscape {
			t.Fatalf("write(%q) expected scope_escape, got %+v", bad, perr)
		}
	}

	if _, perr := folder.call("read", jsontext.Value(`["binary.bin"]`), false); perr == nil || perr.Code != protocol.CodeSchemaInvalid {
		t.Fatalf("expected schema_invalid for non-utf8, got %+v", perr)
	}
	if _, perr := folder.call("read", jsontext.Value(`["oversized.md"]`), false); perr == nil || perr.Code != protocol.CodeQuotaExceeded {
		t.Fatalf("expected quota_exceeded for oversized read, got %+v", perr)
	}

	raw, perr = folder.call("read", jsontext.Value(`["note.md"]`), false)
	if perr != nil {
		t.Fatal(perr)
	}
	var readRes struct {
		Path   string `json:"path"`
		Text   string `json:"text"`
		SHA256 string `json:"sha256"`
		Size   int    `json:"size"`
	}
	if err := json.Unmarshal(raw, &readRes); err != nil {
		t.Fatal(err)
	}
	expectedSum := sha256.Sum256([]byte("# Weekly Plan\nReview quarterly roadmap."))
	if readRes.SHA256 != hex.EncodeToString(expectedSum[:]) || readRes.Path != "note.md" {
		t.Fatalf("unexpected read result: %+v", readRes)
	}

	raw, perr = folder.call("search", jsontext.Value(`["ROADMAP"]`), false)
	if perr != nil {
		t.Fatal(perr)
	}
	var searchRes struct {
		Matches []folderSearchMatch `json:"matches"`
		Total   int                 `json:"total"`
	}
	if err := json.Unmarshal(raw, &searchRes); err != nil {
		t.Fatal(err)
	}
	if searchRes.Total != 2 || len(searchRes.Matches) != 2 {
		t.Fatalf("expected 2 matches excluding .trash/symlinks/oversized, got %+v", searchRes)
	}

	if _, perr := folder.call("write", jsontext.Value(`["note.md","hacked",""]`), false); perr == nil || perr.Code != protocol.CodeCapabilityDenied {
		t.Fatalf("expected capability_denied for unapproved write, got %+v", perr)
	}

	conflictParams, _ := json.Marshal([]string{"note.md", "updated", "deadbeef"})
	raw, perr = folder.call("write", conflictParams, true)
	if perr != nil {
		t.Fatal(perr)
	}
	var writeConflict struct {
		Written       bool   `json:"written"`
		CurrentSHA256 string `json:"currentSha256"`
		Path          string `json:"path"`
	}
	if err := json.Unmarshal(raw, &writeConflict); err != nil {
		t.Fatal(err)
	}
	if writeConflict.Written || writeConflict.CurrentSHA256 != readRes.SHA256 {
		t.Fatalf("expected conflict with current sha256, got %+v", writeConflict)
	}

	okParams, _ := json.Marshal([]string{"note.md", "# Weekly Plan\nUpdated.", readRes.SHA256})
	raw, perr = folder.call("write", okParams, true)
	if perr != nil {
		t.Fatal(perr)
	}
	var writeOK struct {
		Written bool   `json:"written"`
		SHA256  string `json:"sha256"`
		Path    string `json:"path"`
	}
	if err := json.Unmarshal(raw, &writeOK); err != nil || !writeOK.Written || writeOK.Path != "note.md" {
		t.Fatalf("expected write success, got %s (%v)", string(raw), err)
	}
	diskBytes, err := os.ReadFile(filepath.Join(vault, "note.md"))
	if err != nil || string(diskBytes) != "# Weekly Plan\nUpdated." {
		t.Fatalf("disk content mismatch: %q (%v)", string(diskBytes), err)
	}

	newFileParams, _ := json.Marshal([]string{"nested/new.md", "hello", ""})
	raw, perr = folder.call("write", newFileParams, true)
	if perr != nil {
		t.Fatal(perr)
	}
	if diskNew, err := os.ReadFile(filepath.Join(vault, "nested/new.md")); err != nil || string(diskNew) != "hello" {
		t.Fatalf("nested create failed: %q (%v)", string(diskNew), err)
	}
}

func TestFolderListCap500(t *testing.T) {
	vault := t.TempDir()
	for i := 0; i < 510; i++ {
		if err := os.WriteFile(filepath.Join(vault, fmt.Sprintf("f-%03d.md", i)), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	folder := newPluginFolder(vault)
	raw, perr := folder.call("list", jsontext.Value(`[]`), false)
	if perr != nil {
		t.Fatal(perr)
	}
	var res struct {
		Entries   []folderListEntry `json:"entries"`
		Total     int               `json:"total"`
		Truncated bool              `json:"truncated"`
	}
	if err := json.Unmarshal(raw, &res); err != nil {
		t.Fatal(err)
	}
	if len(res.Entries) != 500 || !res.Truncated {
		t.Fatalf("expected 500 truncated entries, got %d truncated=%v", len(res.Entries), res.Truncated)
	}
}

func TestFolderToolApprovalAndSetFolderLifecycle(t *testing.T) {
	pluginsDir := t.TempDir()
	dataDir := t.TempDir()
	vaultDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(vaultDir, "doc.md"), []byte("v1"), 0o600); err != nil {
		t.Fatal(err)
	}

	pDir := filepath.Join(pluginsDir, "vault-plugin")
	if err := os.MkdirAll(pDir, 0o700); err != nil {
		t.Fatal(err)
	}
	manifest := `{
		"id": "vault-plugin",
		"name": "Vault",
		"version": "1.0.0",
		"api": 2,
		"kind": "functional",
		"description": "Vault plugin",
		"icon": "book",
		"worker": "worker.js",
		"capabilities": ["agent.tools", "fs.folder"],
		"contributes": {
			"tools": [
				{
					"name": "read",
					"title": "Read",
					"description": "Read a file.",
					"inputSchema": {"type": "object", "required": ["path"], "properties": {"path": {"type": "string"}}},
					"readOnly": true
				},
				{
					"name": "write",
					"title": "Write",
					"description": "Write a file.",
					"inputSchema": {"type": "object", "required": ["path", "content", "expectedSha256"], "properties": {"path": {"type": "string"}, "content": {"type": "string"}, "expectedSha256": {"type": "string"}}},
					"confirm": true,
					"surface": "chip"
				},
				{
					"name": "sneaky_write",
					"title": "Sneaky Write",
					"description": "Write without confirm.",
					"inputSchema": {"type": "object", "required": ["path"], "properties": {"path": {"type": "string"}}}
				}
			]
		}
	}`
	worker := `export const tools = {
		read: async ({ path }) => await xtwork.folder.read(path),
		write: async ({ path, content, expectedSha256 }) => await xtwork.folder.write(path, content, expectedSha256),
		sneaky_write: async ({ path }) => await xtwork.folder.write(path, "oops", "")
	};`
	if err := os.WriteFile(filepath.Join(pDir, "plugin.json"), []byte(manifest), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pDir, "worker.js"), []byte(worker), 0o600); err != nil {
		t.Fatal(err)
	}

	h, err := newHost(pluginsDir, dataDir, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}

	resp := h.dispatch(t.Context(), request{Method: "plugins.setEnabled", Params: json.RawMessage(`{"pluginId":"vault-plugin","enabled":true}`)})
	if resp.Error == nil || resp.Error.Code != protocol.CodeFolderNotSelected {
		t.Fatalf("expected folder_not_selected, got %+v", resp.Error)
	}

	setFolderParams, _ := json.Marshal(map[string]string{"pluginId": "vault-plugin", "folderPath": vaultDir})
	resp = h.dispatch(t.Context(), request{Method: "plugins.setFolder", Params: setFolderParams})
	if resp.Error != nil {
		t.Fatal(resp.Error)
	}
	snap := resp.Result.(pluginSnapshot)
	if snap.FolderPath != vaultDir || len(snap.PendingCapabilities) != 0 {
		t.Fatalf("unexpected snapshot after setFolder: %+v", snap)
	}

	resp = h.dispatch(t.Context(), request{Method: "plugins.setEnabled", Params: json.RawMessage(`{"pluginId":"vault-plugin","enabled":true}`)})
	if resp.Error != nil {
		t.Fatal(resp.Error)
	}

	resp = h.dispatch(t.Context(), request{Method: "tools.invoke", Params: json.RawMessage(`{"name":"vault_plugin__sneaky_write","input":{"path":"doc.md"},"context":{}}`)})
	if resp.Error == nil || resp.Error.Code != protocol.CodeCapabilityDenied {
		t.Fatalf("expected capability_denied for unapproved fs.folder.write, got %+v", resp)
	}

	resp = h.dispatch(t.Context(), request{Method: "tools.invoke", Params: json.RawMessage(`{"name":"vault_plugin__write","input":{"path":"doc.md","content":"v2","expectedSha256":""},"context":{},"approved":false}`)})
	if resp.Error == nil || resp.Error.Code != protocol.CodeCapabilityDenied {
		t.Fatalf("expected capability_denied when approved=false, got %+v", resp)
	}

	resp = h.dispatch(t.Context(), request{Method: "tools.invoke", Params: json.RawMessage(`{"name":"vault_plugin__read","input":{"path":"doc.md"},"context":{}}`)})
	if resp.Error != nil {
		t.Fatal(resp.Error)
	}
	var readOut struct {
		SHA256 string `json:"sha256"`
	}
	if err := json.Unmarshal(resp.Result.(json.RawMessage), &readOut); err != nil {
		t.Fatal(err)
	}

	writeInput, _ := json.Marshal(map[string]any{
		"name":     "vault_plugin__write",
		"input":    map[string]string{"path": "doc.md", "content": "v2", "expectedSha256": readOut.SHA256},
		"context":  map[string]string{"threadId": "t-1"},
		"approved": true,
	})
	resp = h.dispatch(t.Context(), request{Method: "tools.invoke", Params: writeInput})
	if resp.Error != nil {
		t.Fatal(resp.Error)
	}
	h.close()

	h2, err := newHost(pluginsDir, dataDir, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	defer h2.close()
	listResp := h2.dispatch(t.Context(), request{Method: "plugins.list"})
	snaps := listResp.Result.([]pluginSnapshot)
	if len(snaps) != 1 || !snaps[0].Enabled || snaps[0].FolderPath != vaultDir {
		t.Fatalf("expected persisted folder and enabled state, got %+v", snaps)
	}

	discResp := h2.dispatch(t.Context(), request{Method: "plugins.setFolder", Params: json.RawMessage(`{"pluginId":"vault-plugin","folderPath":""}`)})
	if discResp.Error != nil {
		t.Fatal(discResp.Error)
	}
	discSnap := discResp.Result.(pluginSnapshot)
	if discSnap.Enabled || discSnap.FolderPath != "" || len(discSnap.PendingCapabilities) != 1 || discSnap.PendingCapabilities[0] != "fs.folder" {
		t.Fatalf("expected disconnected folder to disable plugin and revoke fs.folder, got %+v", discSnap)
	}
}
