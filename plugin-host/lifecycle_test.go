package main

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oulkurt/Xtwork-v2/plugin-host/internal/protocol"
)

func writeSyntheticPlugin(t *testing.T, dir, manifest, worker string, extras map[string]string) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "plugin.json"), []byte(manifest), 0o600); err != nil {
		t.Fatal(err)
	}
	if worker != "" {
		if err := os.WriteFile(filepath.Join(dir, "worker.js"), []byte(worker), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	for rel, content := range extras {
		full := filepath.Join(dir, rel)
		if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

func TestInstallReloadUninstallAndCapabilitiesChanged(t *testing.T) {
	builtinsDir := t.TempDir()
	dataDir := t.TempDir()

	writeSyntheticPlugin(t, filepath.Join(builtinsDir, "builtin-one"), `{
		"id":"builtin-one","name":"Builtin","version":"1.0.0","api":2,"kind":"functional",
		"description":"Builtin","icon":"puzzle","worker":"worker.js","capabilities":["agent.tools"],
		"contributes":{"tools":[{"name":"ping","title":"Ping","description":"Ping.","inputSchema":{"type":"object"}}]}
	}`, `export const tools = { ping: () => ({ ok: true }) };`, nil)

	sourceDir := filepath.Join(t.TempDir(), "local-src")
	writeSyntheticPlugin(t, sourceDir, `{
		"id":"local-one","name":"Local One","version":"1.0.0","api":2,"kind":"functional",
		"description":"Local plugin","icon":"puzzle","worker":"worker.js","capabilities":["agent.tools","context"],
		"contributes":{
			"tools":[{"name":"hello","title":"Hello","description":"Say hello.","inputSchema":{"type":"object"},"readOnly":true,"surface":"chip"}],
			"views":[{"id":"main","title":"Main","placement":"panel","entry":"ui/main.html"}],
			"contextKinds":[{"kind":"local-one-item","label":"Item","mentionable":true}]
		}
	}`, `export const tools = { hello: () => ({ v: 1 }) };
		export const onView = (m) => ({ method: m });
		export const onContext = (m, input) => {
			if (m === "search") return [{ id: "i1", label: "Item 1", description: input.query }];
			if (m === "resolve") return { kind: input.kind, id: input.id, text: "resolved" };
			if (m === "suggest") return [{ id: "s1", label: "Suggested", description: input.text }];
			return null;
		};`, map[string]string{
		"ui/main.html": "<h1>Hello</h1>",
		"ui/style.css": "body{}",
	})

	var events []string
	h, err := newHostWithOptions(builtinsDir, dataDir, "", "UTC", hostOptions{
		onEvent: func(event string, _ any) {
			events = append(events, event)
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer h.close()

	collideDir := filepath.Join(t.TempDir(), "collide")
	writeSyntheticPlugin(t, collideDir, `{
		"id":"builtin-one","name":"Collide","version":"1.0.0","api":2,"kind":"functional",
		"description":"Collide","icon":"puzzle","worker":"worker.js","capabilities":[],
		"contributes":{}
	}`, `export const tools = {};`, nil)
	collideParams, _ := json.Marshal(map[string]any{"sourceDir": collideDir, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: collideParams}); resp.Error == nil || resp.Error.Code != protocol.CodePluginManifestInvalid {
		t.Fatalf("expected built-in collision error, got %+v", resp)
	}

	symDir := filepath.Join(t.TempDir(), "sym-src")
	writeSyntheticPlugin(t, symDir, `{
		"id":"sym-plugin","name":"Sym","version":"1.0.0","api":2,"kind":"functional",
		"description":"Sym","icon":"puzzle","worker":"worker.js","capabilities":[],
		"contributes":{}
	}`, `export const tools = {};`, nil)
	if err := os.Symlink("/etc/passwd", filepath.Join(symDir, "bad-link")); err == nil {
		symParams, _ := json.Marshal(map[string]any{"sourceDir": symDir})
		resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: symParams})
		if resp.Error == nil || resp.Error.Details["diagnostics"] == nil {
			t.Fatalf("expected symlink diagnostic error, got %+v", resp)
		}
	}

	installParams, _ := json.Marshal(map[string]any{"sourceDir": sourceDir, "approveCapabilities": false})
	resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installParams})
	if resp.Error != nil {
		t.Fatal(resp.Error)
	}
	snap := resp.Result.(pluginSnapshot)
	if snap.Source != "local" || snap.Enabled || len(snap.PendingCapabilities) != 2 || snap.Revision != 1 {
		t.Fatalf("unexpected unapproved install snapshot: %+v", snap)
	}

	resp = h.dispatch(t.Context(), request{Method: "plugins.setEnabled", Params: json.RawMessage(`{"pluginId":"local-one","enabled":true}`)})
	if resp.Error == nil || resp.Error.Code != protocol.CodeCapabilitiesChanged {
		t.Fatalf("expected capabilities_changed, got %+v", resp)
	}
	pending, _ := resp.Error.Details["pendingCapabilities"].([]string)
	if len(pending) != 2 {
		t.Fatalf("expected 2 pendingCapabilities in error details, got %+v", resp.Error.Details)
	}

	resp = h.dispatch(t.Context(), request{Method: "plugins.setEnabled", Params: json.RawMessage(`{"pluginId":"local-one","enabled":true,"approveCapabilities":true}`)})
	if resp.Error != nil {
		t.Fatal(resp.Error)
	}
	snap = resp.Result.(pluginSnapshot)
	if !snap.Enabled || len(snap.PendingCapabilities) != 0 {
		t.Fatalf("expected enabled after approval, got %+v", snap)
	}

	toolsResp := h.dispatch(t.Context(), request{Method: "tools.list"}).Result.([]toolDescriptor)
	if len(toolsResp) != 2 {
		t.Fatalf("expected 2 enabled tools, got %+v", toolsResp)
	}

	if resp := h.dispatch(t.Context(), request{Method: "tools.invoke", Params: json.RawMessage(`{"name":"local_one__hello","input":{},"context":{"threadId":"t-1"}}`)}); resp.Error != nil || string(resp.Result.(json.RawMessage)) != `{"v":1}` {
		t.Fatalf("unexpected invoke result before reload: %+v", resp)
	}

	if err := os.WriteFile(filepath.Join(sourceDir, "plugin.json"), []byte(`{invalid json`), 0o600); err != nil {
		t.Fatal(err)
	}
	resp = h.dispatch(t.Context(), request{Method: "plugins.reload", Params: json.RawMessage(`{"pluginId":"local-one"}`)})
	if resp.Error == nil || resp.Error.Code != protocol.CodePluginManifestInvalid || resp.Error.Details["diagnostics"] == nil {
		t.Fatalf("expected reload validation error with diagnostics, got %+v", resp)
	}
	if resp := h.dispatch(t.Context(), request{Method: "tools.invoke", Params: json.RawMessage(`{"name":"local_one__hello","input":{},"context":{}}`)}); resp.Error != nil || string(resp.Result.(json.RawMessage)) != `{"v":1}` {
		t.Fatalf("expected previous snapshot/worker intact after failed reload, got %+v", resp)
	}

	writeSyntheticPlugin(t, sourceDir, `{
		"id":"local-one","name":"Local One","version":"1.1.0","api":2,"kind":"functional",
		"description":"Local plugin","icon":"puzzle","worker":"worker.js","capabilities":["agent.tools","context","notify"],
		"contributes":{
			"tools":[{"name":"hello","title":"Hello","description":"Say hello.","inputSchema":{"type":"object"},"readOnly":true,"surface":"chip"}],
			"views":[{"id":"main","title":"Main","placement":"panel","entry":"ui/main.html"}],
			"contextKinds":[{"kind":"local-one-item","label":"Item","mentionable":true}]
		}
	}`, `export const tools = { hello: () => ({ v: 2 }) };
		export const onView = (m) => ({ method: m });
		export const onContext = (m, input) => ({ m, input });`, map[string]string{
		"ui/main.html": "<h1>Hello v2</h1>",
	})
	resp = h.dispatch(t.Context(), request{Method: "plugins.reload", Params: json.RawMessage(`{"pluginId":"local-one"}`)})
	if resp.Error != nil {
		t.Fatal(resp.Error)
	}
	reloadedSnap := resp.Result.(pluginSnapshot)
	if reloadedSnap.Revision != 2 || reloadedSnap.Enabled || len(reloadedSnap.PendingCapabilities) != 1 || reloadedSnap.PendingCapabilities[0] != "notify" {
		t.Fatalf("expected disabled with pending notify after reload, got %+v", reloadedSnap)
	}

	resp = h.dispatch(t.Context(), request{Method: "plugins.setEnabled", Params: json.RawMessage(`{"pluginId":"local-one","enabled":true,"approveCapabilities":true}`)})
	if resp.Error != nil {
		t.Fatal(resp.Error)
	}
	if resp := h.dispatch(t.Context(), request{Method: "tools.invoke", Params: json.RawMessage(`{"name":"local_one__hello","input":{},"context":{}}`)}); resp.Error != nil || string(resp.Result.(json.RawMessage)) != `{"v":2}` {
		t.Fatalf("expected updated worker v2 after reload, got %+v", resp)
	}

	if resp := h.dispatch(t.Context(), request{Method: "plugins.uninstall", Params: json.RawMessage(`{"pluginId":"builtin-one"}`)}); resp.Error == nil || resp.Error.Code != protocol.CodeCapabilityDenied {
		t.Fatalf("expected uninstall builtin to be denied, got %+v", resp)
	}

	pluginDataDir := filepath.Join(dataDir, "local-one")
	if err := os.MkdirAll(pluginDataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pluginDataDir, "storage.json"), []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}

	resp = h.dispatch(t.Context(), request{Method: "plugins.uninstall", Params: json.RawMessage(`{"pluginId":"local-one","deleteData":true}`)})
	if resp.Error != nil {
		t.Fatal(resp.Error)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "installed", "local-one")); !os.IsNotExist(err) {
		t.Fatalf("expected installed dir deleted")
	}
	if _, err := os.Stat(pluginDataDir); !os.IsNotExist(err) {
		t.Fatalf("expected plugin data dir deleted when deleteData=true")
	}
	if len(events) == 0 {
		t.Fatal("expected snapshotChanged events to be emitted")
	}
}

func TestViewsAssetContextAndAuditLog(t *testing.T) {
	pluginsDir := t.TempDir()
	dataDir := t.TempDir()

	pDir := filepath.Join(pluginsDir, "ctx-plugin")
	writeSyntheticPlugin(t, pDir, `{
		"id":"ctx-plugin","name":"Context Plugin","version":"1.0.0","api":2,"kind":"functional",
		"description":"Context and view","icon":"puzzle","worker":"worker.js","capabilities":["agent.tools","context"],
		"contributes":{
			"tools":[{"name":"echo","title":"Echo","description":"Echo.","inputSchema":{"type":"object"}}],
			"views":[{"id":"panel","title":"Panel","placement":"panel","entry":"ui/index.html"}],
			"contextKinds":[{"kind":"ctx-plugin-doc","label":"Doc","mentionable":true}]
		}
	}`, `export const tools = { echo: () => ({ ok: true }) };
		export const onView = (m, input) => ({ viewMethod: m, input });
		export const onContext = (method, input) => {
			if (method === "search") return [{ id: "d1", label: "Doc 1", description: input.query }];
			if (method === "resolve") return { kind: input.kind, id: input.id, content: "hello" };
			if (method === "suggest") {
				if (input.text === "hang") { while (true) {} }
				return [{ id: "d2", label: "Doc 2", description: "suggested" }];
			}
			return null;
		};`, map[string]string{
		"ui/index.html": "<html>ok</html>",
		"ui/app.js":     "console.log(1);",
		"secret.txt":    "not-in-ui",
	})
	h, err := newHost(pluginsDir, dataDir, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	defer h.close()
	_ = os.Symlink("/etc/passwd", filepath.Join(pDir, "ui/escape.html"))

	assetResp := h.dispatch(t.Context(), request{Method: "views.asset", Params: json.RawMessage(`{"pluginId":"ctx-plugin","viewId":"panel"}`)})
	if assetResp.Error != nil {
		t.Fatal(assetResp.Error)
	}
	assetMap := assetResp.Result.(map[string]any)
	decoded, err := base64.StdEncoding.DecodeString(assetMap["bodyBase64"].(string))
	if err != nil || string(decoded) != "<html>ok</html>" || !strings.Contains(assetMap["contentType"].(string), "text/html") {
		t.Fatalf("unexpected view asset response: %+v", assetMap)
	}

	jsResp := h.dispatch(t.Context(), request{Method: "views.asset", Params: json.RawMessage(`{"pluginId":"ctx-plugin","viewId":"panel","assetPath":"app.js"}`)})
	if jsResp.Error != nil {
		t.Fatal(jsResp.Error)
	}

	for _, badAsset := range []string{"../secret.txt", "ui/../secret.txt", "/etc/passwd", `ui\index.html`, "escape.html"} {
		params, _ := json.Marshal(map[string]string{"pluginId": "ctx-plugin", "viewId": "panel", "assetPath": badAsset})
		if resp := h.dispatch(t.Context(), request{Method: "views.asset", Params: params}); resp.Error == nil || resp.Error.Code != protocol.CodeScopeEscape {
			if badAsset == "escape.html" && resp.Error != nil && resp.Error.Code == protocol.CodePathUnresolved {
				continue
			}
			t.Fatalf("views.asset(%q) expected scope_escape, got %+v", badAsset, resp)
		}
	}

	viewResp := h.dispatch(t.Context(), request{Method: "views.call", Params: json.RawMessage(`{"pluginId":"ctx-plugin","method":"refresh","input":{"page":1}}`)})
	if viewResp.Error != nil || !strings.Contains(string(viewResp.Result.(json.RawMessage)), `"viewMethod":"refresh"`) {
		t.Fatalf("unexpected views.call result: %+v", viewResp)
	}

	searchResp := h.dispatch(t.Context(), request{Method: "context.search", Params: json.RawMessage(`{"query":"hello","limit":5}`)})
	if searchResp.Error != nil {
		t.Fatal(searchResp.Error)
	}
	items := searchResp.Result.([]contextSearchItem)
	if len(items) != 1 || items[0].PluginID != "ctx-plugin" || items[0].Kind != "ctx-plugin-doc" || items[0].ID != "d1" {
		t.Fatalf("unexpected context.search result: %+v", items)
	}

	resolveResp := h.dispatch(t.Context(), request{Method: "context.resolve", Params: json.RawMessage(`{"pluginId":"ctx-plugin","kind":"ctx-plugin-doc","id":"d1"}`)})
	if resolveResp.Error != nil || !strings.Contains(string(resolveResp.Result.(json.RawMessage)), `"content":"hello"`) {
		t.Fatalf("unexpected context.resolve result: %+v", resolveResp)
	}

	suggestResp := h.dispatch(t.Context(), request{Method: "context.suggest", Params: json.RawMessage(`{"text":"hello"}`)})
	if suggestResp.Error != nil {
		t.Fatal(suggestResp.Error)
	}
	sItems := suggestResp.Result.([]contextSearchItem)
	if len(sItems) != 1 || sItems[0].ID != "d2" {
		t.Fatalf("unexpected context.suggest result: %+v", sItems)
	}

	suggestSingleResp := h.dispatch(t.Context(), request{Method: "context.suggest", Params: json.RawMessage(`{"pluginId":"ctx-plugin","text":"hello"}`)})
	if suggestSingleResp.Error != nil {
		t.Fatal(suggestSingleResp.Error)
	}
	sSingleItems := suggestSingleResp.Result.([]contextSearchItem)
	if len(sSingleItems) != 1 || sSingleItems[0].PluginID != "ctx-plugin" || sSingleItems[0].ID != "d2" {
		t.Fatalf("unexpected targeted context.suggest result: %+v", sSingleItems)
	}

	timeoutResp := h.dispatch(t.Context(), request{Method: "context.suggest", Params: json.RawMessage(`{"pluginId":"ctx-plugin","text":"hang"}`)})
	if timeoutResp.Error == nil || timeoutResp.Error.Code != protocol.CodePluginTimeout {
		t.Fatalf("expected 1s plugin_timeout on context.suggest hang, got %+v", timeoutResp)
	}

	auditResp := h.dispatch(t.Context(), request{Method: "plugins.audit", Params: json.RawMessage(`{"pluginId":"ctx-plugin","limit":10}`)})
	if auditResp.Error != nil {
		t.Fatal(auditResp.Error)
	}
	recs := auditResp.Result.([]auditRecord)
	if len(recs) < 5 {
		t.Fatalf("expected >= 5 audit records, got %+v", recs)
	}
}

func TestIdleEvictionAndCrashCircuitBreaker(t *testing.T) {
	pluginsDir := t.TempDir()
	dataDir := t.TempDir()

	writeSyntheticPlugin(t, filepath.Join(pluginsDir, "flaky"), `{
		"id":"flaky","name":"Flaky","version":"1.0.0","api":2,"kind":"functional",
		"description":"Flaky","icon":"puzzle","worker":"worker.js","capabilities":["agent.tools"],
		"contributes":{"tools":[{"name":"run","title":"Run","description":"Run.","inputSchema":{"type":"object"}}]}
	}`, `export const tools = {
		run: ({ hang }) => {
			if (hang) { while (true) {} }
			return { ok: true };
		}
	};`, nil)

	h, err := newHostWithOptions(pluginsDir, dataDir, "", "UTC", hostOptions{
		idleTimeout: 50 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer h.close()

	if resp := h.dispatch(t.Context(), request{Method: "tools.invoke", Params: json.RawMessage(`{"name":"flaky__run","input":{},"context":{}}`)}); resp.Error != nil {
		t.Fatal(resp.Error)
	}

	deadline := time.Now().Add(2 * time.Second)
	evicted := false
	for time.Now().Before(deadline) {
		snaps := h.dispatch(t.Context(), request{Method: "plugins.list"}).Result.([]pluginSnapshot)
		if snaps[0].State == "stopped" {
			evicted = true
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !evicted {
		t.Fatal("expected idle worker to be evicted back to stopped state")
	}

	p := h.plugins[0]
	for i := 0; i < 5; i++ {
		h.recordCrash(p, "simulated crash")
	}
	snaps := h.dispatch(t.Context(), request{Method: "plugins.list"}).Result.([]pluginSnapshot)
	if snaps[0].State != "failed" || snaps[0].Error == "" {
		t.Fatalf("expected failed state after 5 crashes, got %+v", snaps[0])
	}

	if resp := h.dispatch(t.Context(), request{Method: "tools.invoke", Params: json.RawMessage(`{"name":"flaky__run","input":{},"context":{}}`)}); resp.Error == nil || resp.Error.Code != protocol.CodePluginFailed {
		t.Fatalf("expected plugin_failed while in failed state, got %+v", resp)
	}

	if resp := h.dispatch(t.Context(), request{Method: "plugins.setEnabled", Params: json.RawMessage(`{"pluginId":"flaky","enabled":true}`)}); resp.Error != nil {
		t.Fatal(resp.Error)
	}
	if resp := h.dispatch(t.Context(), request{Method: "tools.invoke", Params: json.RawMessage(`{"name":"flaky__run","input":{},"context":{}}`)}); resp.Error != nil {
		t.Fatalf("expected recovered plugin to run after setEnabled(true), got %+v", resp.Error)
	}
}

func TestHostServeJSONLAsyncEventsHaveNoID(t *testing.T) {
	pluginsDir := t.TempDir()
	dataDir := t.TempDir()

	writeSyntheticPlugin(t, filepath.Join(pluginsDir, "ev-plugin"), `{
		"id":"ev-plugin","name":"Event Plugin","version":"1.0.0","api":2,"kind":"functional",
		"description":"Events","icon":"bell","worker":"worker.js","capabilities":["agent.tools","notify"],
		"contributes":{"tools":[{"name":"ping","title":"Ping","description":"Ping.","inputSchema":{"type":"object"}}]}
	}`, `export const tools = {
		ping: async () => {
			await xtwork.notify({ title: "Hello from pipe" });
			return { sent: true };
		}
	};`, nil)

	h, err := newHost(pluginsDir, dataDir, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	defer h.close()

	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	serveDone := make(chan error, 1)
	go func() {
		serveDone <- h.serve(ctx, inR, outW)
	}()

	scanner := bufio.NewScanner(outR)
	seenNotify := false
	seenSnapshot := false
	seenResp1 := false
	seenResp2 := false

	readLine := func() map[string]any {
		t.Helper()
		lineCh := make(chan string, 1)
		go func() {
			if scanner.Scan() {
				lineCh <- scanner.Text()
			} else {
				close(lineCh)
			}
		}()
		select {
		case line, ok := <-lineCh:
			if !ok {
				t.Fatalf("stdout closed prematurely: err=%v", scanner.Err())
			}
			var raw map[string]any
			if err := json.Unmarshal([]byte(line), &raw); err != nil {
				t.Fatalf("invalid JSON frame %q: %v", line, err)
			}
			return raw
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for JSONL frames: notify=%v snap=%v r1=%v r2=%v", seenNotify, seenSnapshot, seenResp1, seenResp2)
			return nil
		}
	}

	if _, err := io.WriteString(inW, `{"id":1,"method":"tools.invoke","params":{"name":"ev_plugin__ping","input":{},"context":{}}}`+"\n"); err != nil {
		t.Fatal(err)
	}
	for !(seenNotify && seenResp1) {
		raw := readLine()
		if evName, hasEvent := raw["event"].(string); hasEvent {
			if _, hasID := raw["id"]; hasID {
				t.Fatalf("async event frame must NOT have id field: %+v", raw)
			}
			if evName == "server.notify" {
				seenNotify = true
			}
		} else if idVal, hasID := raw["id"].(float64); hasID && idVal == 1 {
			seenResp1 = true
		}
	}

	if _, err := io.WriteString(inW, `{"id":2,"method":"plugins.setEnabled","params":{"pluginId":"ev-plugin","enabled":false}}`+"\n"); err != nil {
		t.Fatal(err)
	}
	for !(seenSnapshot && seenResp2) {
		raw := readLine()
		if evName, hasEvent := raw["event"].(string); hasEvent {
			if _, hasID := raw["id"]; hasID {
				t.Fatalf("async event frame must NOT have id field: %+v", raw)
			}
			if evName == "server.snapshotChanged" {
				seenSnapshot = true
			}
		} else if idVal, hasID := raw["id"].(float64); hasID && idVal == 2 {
			seenResp2 = true
		}
	}

	_ = inW.Close()
	cancel()
	_ = inR.Close()
	_ = outR.Close()
	_ = outW.Close()
	<-serveDone
}

func awaitResponse(t *testing.T, ch <-chan response, label string) response {
	t.Helper()
	select {
	case resp := <-ch:
		return resp
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for %s response", label)
		return response{}
	}
}

func awaitSignal(t *testing.T, ch <-chan struct{}, label string) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for %s", label)
	}
}

func TestConcurrentInvokeAndUninstall(t *testing.T) {
	builtinsDir := t.TempDir()
	dataDir := t.TempDir()
	sourceDir := filepath.Join(t.TempDir(), "local-src")

	writeSyntheticPlugin(t, sourceDir, `{
		"id":"local-one","name":"Local One","version":"1.0.0","api":2,"kind":"functional",
		"description":"Local plugin","icon":"puzzle","worker":"worker.js","capabilities":["agent.tools","notify"],
		"contributes":{"tools":[
			{"name":"ping","title":"Ping","description":"Ping.","inputSchema":{"type":"object"}}
		]}
	}`, `export const tools = {
		ping: async () => {
			await xtwork.notify({ title: "ping-ran" });
			return { ok: true };
		}
	};`, nil)

	paused := make(chan struct{})
	release := make(chan struct{})
	var pauseOnce sync.Once
	var releaseOnce sync.Once
	var armed atomic.Bool
	var pingNotified atomic.Bool
	releaseInvoke := func() {
		releaseOnce.Do(func() { close(release) })
	}

	h, err := newHostWithOptions(builtinsDir, dataDir, "", "UTC", hostOptions{
		onEvent: func(event string, payload any) {
			if event == "server.notify" {
				if np, ok := payload.(notifyEventPayload); ok && np.Title == "ping-ran" && armed.Load() {
					pingNotified.Store(true)
				}
			}
		},
		beforeOpLock: func(op string) {
			if op == "invoke" && armed.Load() {
				pauseOnce.Do(func() { close(paused) })
				<-release
			}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer h.close()
	defer releaseInvoke()

	installParams, _ := json.Marshal(map[string]any{"sourceDir": sourceDir, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installParams}); resp.Error != nil {
		t.Fatal(resp.Error)
	}
	if resp := h.dispatch(t.Context(), request{Method: "tools.invoke", Params: json.RawMessage(`{"name":"local_one__ping","input":{},"context":{}}`)}); resp.Error != nil {
		t.Fatal(resp.Error)
	}

	armed.Store(true)
	invokeCh := make(chan response, 1)
	go func() {
		invokeCh <- h.dispatch(t.Context(), request{
			Method: "tools.invoke",
			Params: json.RawMessage(`{"name":"local_one__ping","input":{},"context":{}}`),
		})
	}()

	awaitSignal(t, paused, "tools.invoke before opMu")

	uninstallResp := h.dispatch(t.Context(), request{
		Method: "plugins.uninstall",
		Params: json.RawMessage(`{"pluginId":"local-one"}`),
	})
	if uninstallResp.Error != nil {
		t.Fatalf("expected uninstall to succeed, got %+v", uninstallResp)
	}

	releaseInvoke()

	invokeResp := awaitResponse(t, invokeCh, "tools.invoke")
	if invokeResp.Error == nil || invokeResp.Error.Code != protocol.CodePluginNotEnabled {
		t.Errorf("expected queued tools.invoke after uninstall to fail with %q, got %+v", protocol.CodePluginNotEnabled, invokeResp)
	}
	if pingNotified.Load() {
		t.Error("expected queued ping tool never to run in a zombie worker after uninstall")
	}
	snaps := h.dispatch(t.Context(), request{Method: "plugins.list"}).Result.([]pluginSnapshot)
	if len(snaps) != 0 {
		t.Errorf("expected plugins.list to be empty after uninstall, got %+v", snaps)
	}
}

func TestConcurrentReloadAndUninstall(t *testing.T) {
	builtinsDir := t.TempDir()
	dataDir := t.TempDir()
	sourceDir := filepath.Join(t.TempDir(), "local-src")

	writeSyntheticPlugin(t, sourceDir, `{
		"id":"local-one","name":"Local One","version":"1.0.0","api":2,"kind":"functional",
		"description":"Local plugin","icon":"puzzle","worker":"worker.js","capabilities":["agent.tools"],
		"contributes":{"tools":[{"name":"ping","title":"Ping","description":"Ping.","inputSchema":{"type":"object"}}]}
	}`, `export const tools = { ping: () => ({ v: 1 }) };`, nil)

	paused := make(chan struct{})
	release := make(chan struct{})
	var pauseOnce sync.Once
	var releaseOnce sync.Once
	releaseReload := func() {
		releaseOnce.Do(func() { close(release) })
	}

	h, err := newHostWithOptions(builtinsDir, dataDir, "", "UTC", hostOptions{
		beforeOpLock: func(op string) {
			if op == "reload" {
				pauseOnce.Do(func() { close(paused) })
				<-release
			}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	closed := false
	defer func() {
		releaseReload()
		if !closed {
			h.close()
		}
	}()

	installParams, _ := json.Marshal(map[string]any{"sourceDir": sourceDir, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installParams}); resp.Error != nil {
		t.Fatal(resp.Error)
	}

	writeSyntheticPlugin(t, sourceDir, `{
		"id":"local-one","name":"Local One","version":"1.1.0","api":2,"kind":"functional",
		"description":"Local plugin v2","icon":"puzzle","worker":"worker.js","capabilities":["agent.tools"],
		"contributes":{"tools":[{"name":"ping","title":"Ping","description":"Ping.","inputSchema":{"type":"object"}}]}
	}`, `export const tools = { ping: () => ({ v: 2 }) };`, nil)

	reloadCh := make(chan response, 1)
	go func() {
		reloadCh <- h.dispatch(t.Context(), request{
			Method: "plugins.reload",
			Params: json.RawMessage(`{"pluginId":"local-one"}`),
		})
	}()

	awaitSignal(t, paused, "plugins.reload after staging before opMu")

	uninstallResp := h.dispatch(t.Context(), request{
		Method: "plugins.uninstall",
		Params: json.RawMessage(`{"pluginId":"local-one"}`),
	})
	if uninstallResp.Error != nil {
		t.Fatalf("expected uninstall to succeed, got %+v", uninstallResp)
	}

	releaseReload()

	reloadResp := awaitResponse(t, reloadCh, "plugins.reload")
	if reloadResp.Error == nil || reloadResp.Error.Code != protocol.CodePathUnresolved {
		t.Errorf("expected queued plugins.reload after uninstall to fail with %q, got %+v", protocol.CodePathUnresolved, reloadResp)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "installed", "local-one")); !os.IsNotExist(err) {
		t.Errorf("expected installed/local-one not to exist on disk after uninstall, stat err=%v", err)
	}

	h.close()
	closed = true

	reopened, err := newHost(builtinsDir, dataDir, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.close()

	snaps := reopened.dispatch(t.Context(), request{Method: "plugins.list"}).Result.([]pluginSnapshot)
	if len(snaps) != 0 {
		t.Errorf("expected reopened host not to load uninstalled plugin, got %+v", snaps)
	}
}

func TestConcurrentUnapprovedInvokeAndConfirmReload(t *testing.T) {
	builtinsDir := t.TempDir()
	dataDir := t.TempDir()
	sourceDir := filepath.Join(t.TempDir(), "local-src")

	writeSyntheticPlugin(t, sourceDir, `{
		"id":"local-one","name":"Local One","version":"1.0.0","api":2,"kind":"functional",
		"description":"Local plugin","icon":"puzzle","worker":"worker.js","capabilities":["agent.tools"],
		"contributes":{"tools":[
			{"name":"action","title":"Action","description":"Action.","inputSchema":{"type":"object"},"confirm":false}
		]}
	}`, `export const tools = { action: () => ({ v: 1 }) };`, nil)

	paused := make(chan struct{})
	release := make(chan struct{})
	var pauseOnce sync.Once
	var releaseOnce sync.Once
	var armed atomic.Bool
	releaseInvoke := func() {
		releaseOnce.Do(func() { close(release) })
	}

	h, err := newHostWithOptions(builtinsDir, dataDir, "", "UTC", hostOptions{
		beforeOpLock: func(op string) {
			if op == "invoke" && armed.Load() {
				pauseOnce.Do(func() { close(paused) })
				<-release
			}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer h.close()
	defer releaseInvoke()

	installParams, _ := json.Marshal(map[string]any{"sourceDir": sourceDir, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installParams}); resp.Error != nil {
		t.Fatal(resp.Error)
	}

	armed.Store(true)
	invokeCh := make(chan response, 1)
	go func() {
		invokeCh <- h.dispatch(t.Context(), request{
			Method: "tools.invoke",
			Params: json.RawMessage(`{"name":"local_one__action","input":{},"context":{},"approved":false}`),
		})
	}()

	awaitSignal(t, paused, "unapproved tools.invoke before opMu")

	writeSyntheticPlugin(t, sourceDir, `{
		"id":"local-one","name":"Local One","version":"1.1.0","api":2,"kind":"functional",
		"description":"Local plugin v2","icon":"puzzle","worker":"worker.js","capabilities":["agent.tools"],
		"contributes":{"tools":[
			{"name":"action","title":"Action","description":"Action.","inputSchema":{"type":"object"},"confirm":true}
		]}
	}`, `export const tools = { action: () => ({ v: 2 }) };`, nil)

	reloadResp := h.dispatch(t.Context(), request{
		Method: "plugins.reload",
		Params: json.RawMessage(`{"pluginId":"local-one"}`),
	})
	if reloadResp.Error != nil {
		t.Fatalf("expected reload to succeed, got %+v", reloadResp)
	}

	armed.Store(false)
	releaseInvoke()

	unapprovedResp := awaitResponse(t, invokeCh, "unapproved tools.invoke")
	if unapprovedResp.Error == nil || unapprovedResp.Error.Code != protocol.CodeCapabilityDenied {
		t.Fatalf("expected queued unapproved tools.invoke after confirm:true reload to fail with %q, got %+v", protocol.CodeCapabilityDenied, unapprovedResp)
	}

	approvedResp := h.dispatch(t.Context(), request{
		Method: "tools.invoke",
		Params: json.RawMessage(`{"name":"local_one__action","input":{},"context":{},"approved":true}`),
	})
	if approvedResp.Error != nil || string(approvedResp.Result.(json.RawMessage)) != `{"v":2}` {
		t.Fatalf("expected follow-up approved tools.invoke to succeed on v2 worker, got %+v", approvedResp)
	}
}

func TestConcurrentSetEnabledAndSetFolderBehindUninstall(t *testing.T) {
	builtinsDir := t.TempDir()
	dataDir := t.TempDir()
	sourceDir := filepath.Join(t.TempDir(), "local-src")
	folder1 := t.TempDir()
	folder2 := t.TempDir()

	writeSyntheticPlugin(t, sourceDir, `{
		"id":"local-one","name":"Local One","version":"1.0.0","api":2,"kind":"functional",
		"description":"Local plugin","icon":"puzzle","worker":"worker.js","capabilities":["agent.tools","fs.folder"],
		"contributes":{"tools":[{"name":"ping","title":"Ping","description":"Ping.","inputSchema":{"type":"object"}}]}
	}`, `export const tools = { ping: () => ({ ok: true }) };`, nil)

	setEnabledPaused := make(chan struct{})
	setFolderPaused := make(chan struct{})
	release := make(chan struct{})
	var setEnabledOnce sync.Once
	var setFolderOnce sync.Once
	var releaseOnce sync.Once
	var armed atomic.Bool
	releaseAll := func() {
		releaseOnce.Do(func() { close(release) })
	}

	h, err := newHostWithOptions(builtinsDir, dataDir, "", "UTC", hostOptions{
		beforeOpLock: func(op string) {
			if !armed.Load() {
				return
			}
			if op == "setEnabled" {
				setEnabledOnce.Do(func() { close(setEnabledPaused) })
				<-release
			} else if op == "setFolder" {
				setFolderOnce.Do(func() { close(setFolderPaused) })
				<-release
			}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer h.close()
	defer releaseAll()

	installParams, _ := json.Marshal(map[string]any{"sourceDir": sourceDir, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installParams}); resp.Error != nil {
		t.Fatal(resp.Error)
	}
	setFolder1Params, _ := json.Marshal(map[string]any{"pluginId": "local-one", "folderPath": folder1})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.setFolder", Params: setFolder1Params}); resp.Error != nil {
		t.Fatal(resp.Error)
	}
	if resp := h.dispatch(t.Context(), request{Method: "plugins.setEnabled", Params: json.RawMessage(`{"pluginId":"local-one","enabled":true,"approveCapabilities":true}`)}); resp.Error != nil {
		t.Fatal(resp.Error)
	}

	armed.Store(true)
	setEnabledCh := make(chan response, 1)
	go func() {
		setEnabledCh <- h.dispatch(t.Context(), request{
			Method: "plugins.setEnabled",
			Params: json.RawMessage(`{"pluginId":"local-one","enabled":false}`),
		})
	}()

	setFolder2Params, _ := json.Marshal(map[string]any{"pluginId": "local-one", "folderPath": folder2})
	setFolderCh := make(chan response, 1)
	go func() {
		setFolderCh <- h.dispatch(t.Context(), request{
			Method: "plugins.setFolder",
			Params: setFolder2Params,
		})
	}()

	awaitSignal(t, setEnabledPaused, "plugins.setEnabled before opMu")
	awaitSignal(t, setFolderPaused, "plugins.setFolder before opMu")

	uninstallResp := h.dispatch(t.Context(), request{
		Method: "plugins.uninstall",
		Params: json.RawMessage(`{"pluginId":"local-one"}`),
	})
	if uninstallResp.Error != nil {
		t.Fatalf("expected uninstall to succeed, got %+v", uninstallResp)
	}

	releaseAll()

	setEnabledResp := awaitResponse(t, setEnabledCh, "plugins.setEnabled")
	if setEnabledResp.Error == nil || setEnabledResp.Error.Code != protocol.CodePathUnresolved {
		t.Errorf("expected queued plugins.setEnabled after uninstall to fail with %q, got %+v", protocol.CodePathUnresolved, setEnabledResp)
	}
	setFolderResp := awaitResponse(t, setFolderCh, "plugins.setFolder")
	if setFolderResp.Error == nil || setFolderResp.Error.Code != protocol.CodePathUnresolved {
		t.Errorf("expected queued plugins.setFolder after uninstall to fail with %q, got %+v", protocol.CodePathUnresolved, setFolderResp)
	}
	snaps := h.dispatch(t.Context(), request{Method: "plugins.list"}).Result.([]pluginSnapshot)
	if len(snaps) != 0 {
		t.Errorf("expected plugins.list to be empty after uninstall, got %+v", snaps)
	}
}
