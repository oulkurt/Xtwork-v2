package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/oulkurt/Xtwork-v2/plugin-host/internal/plugins"
	"github.com/oulkurt/Xtwork-v2/plugin-host/internal/protocol"
)

func authorizeScoped(t *testing.T, h *host, id string) pluginSnapshot {
	t.Helper()
	_, perr := h.setEnabled(setEnabledParams{PluginID: id, Enabled: true, ApproveCapabilities: true})
	if perr == nil || perr.Code != protocol.CodeCapabilitiesChanged || perr.Details["permissions"] == nil {
		t.Fatalf("blind approval did not fail for %s: %v", id, perr)
	}
	snap, perr := h.setEnabled(setEnabledParams{PluginID: id, Enabled: true, ApproveCapabilities: true, PermissionKey: perr.Details["permissionKey"].(string)})
	if perr != nil {
		t.Fatal(perr)
	}
	return snap.(pluginSnapshot)
}

func TestScopedGrantsTrackReloadAndRestart(t *testing.T) {
	source, data, builtins := t.TempDir(), t.TempDir(), t.TempDir()
	const manifest = `{"id":"auth","api":2,"kind":"functional","name":"Auth","description":"","version":"1.0.0","icon":"key","worker":"worker.js","capabilities":["network.http","storage"],"permissions":{"httpOrigins":["https://auth.example.com"]},"contributes":{}}`
	writeSyntheticPlugin(t, source, manifest, "export const tools = {};", nil)
	start := func() *host {
		h, err := newHost(builtins, data, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		return h
	}
	h := start()
	installed, perr := h.installPlugin(installParams{SourceDir: source, ApproveCapabilities: true})
	if perr != nil || installed.(pluginSnapshot).Enabled {
		t.Fatalf("grant at install: %v", perr)
	}
	first := authorizeScoped(t, h, "auth")
	h.close()
	h = start()
	if !h.plugins[0].enabled {
		t.Fatal("unchanged approval not restored")
	}
	changed := strings.Replace(manifest, "auth.example.com", "new.example.com", 1)
	writeSyntheticPlugin(t, source, changed, "export const tools = {};", nil)
	raw, perr := h.reloadPlugin(reloadParams{PluginID: "auth"})
	if perr != nil {
		t.Fatal(perr)
	}
	next := raw.(pluginSnapshot)
	if next.Enabled || !slices.Equal(next.PendingCapabilities, []string{"network.http"}) || next.PermissionKey == first.PermissionKey {
		t.Fatalf("changed origin kept grant: %+v", next)
	}
	if _, e := h.setEnabled(setEnabledParams{PluginID: "auth", Enabled: true, ApproveCapabilities: true, PermissionKey: first.PermissionKey}); e == nil || e.Code != protocol.CodeCapabilitiesChanged {
		t.Fatalf("stale consent allowed: %v", e)
	}
	authorizeScoped(t, h, "auth")
	h.close()
	if err := os.WriteFile(filepath.Join(data, "installed", "auth", "plugin.json"), []byte(manifest), 0600); err != nil {
		t.Fatal(err)
	}
	h = start()
	defer h.close()
	if h.plugins[0].enabled || slices.Contains(h.plugins[0].load.Capabilities, "network.http") {
		t.Fatal("restored stale scope")
	}
}

func TestServiceIsolationAndLifecycle(t *testing.T) {
	builtins := t.TempDir()
	writeSyntheticPlugin(t, filepath.Join(builtins, "auth"), `{"id":"auth","api":2,"kind":"functional","name":"Auth","description":"","version":"1.0.0","icon":"key","worker":"worker.js","capabilities":["services.provide","services.call","storage"],"permissions":{"provides":[{"pluginId":"reports","method":"profile"},{"pluginId":"reports","method":"hidden"}],"uses":[{"pluginId":"reports","method":"loop"}]},"contributes":{}}`,
		`let n=0; export async function onService(method,input,context){
 if(input.nested) return xtwork.services.call("reports","loop",{});
 if(input.fail) throw new Error("private provider message");
 if(input.huge) return "a".repeat(33000);
 return {caller:context.callerId,visits:++n,hasStore:!!xtwork.storage};
 }`, nil)
	writeSyntheticPlugin(t, filepath.Join(builtins, "reports"), `{"id":"reports","api":2,"kind":"functional","name":"Reports","description":"","version":"1.0.0","icon":"key","worker":"worker.js","capabilities":["services.call"],"permissions":{"uses":[{"pluginId":"auth","method":"profile"},{"pluginId":"auth","method":"denied"}]},"contributes":{"views":[{"id":"main","title":"Main","placement":"sidebar","entry":"ui/main.html"}]}}`,
		`export async function onView(method,input){
 if(method==="bindings")return [typeof fetch,typeof xtwork.storage,typeof xtwork.http,typeof xtwork.channels,typeof xtwork.openExternal];
 return xtwork.services.call("auth",method,input);
 }`, map[string]string{"ui/main.html": "<html></html>"})
	h, err := newHost(builtins, t.TempDir(), "", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	defer h.close()
	authorizeScoped(t, h, "reports")
	invoke := func(method, input string) (string, *protocol.Error) {
		data, _ := json.Marshal(viewCallParams{PluginID: "reports", Method: method, Input: json.RawMessage(input)})
		value, e := h.dispatchViewCall(t.Context(), data)
		raw, _ := json.Marshal(value)
		return string(raw), e
	}
	denied := func(method, input string, code protocol.Code) {
		t.Helper()
		_, e := invoke(method, input)
		if e == nil || e.Code != code || strings.Contains(e.Message, "private provider message") {
			t.Fatalf("expected safe %s for %s %s, got %v", code, method, input, e)
		}
	}
	denied("profile", "{}", protocol.CodePluginNotEnabled)
	authorizeScoped(t, h, "auth")
	if out, e := invoke("bindings", "{}"); e != nil || strings.Count(out, "undefined") != 5 {
		t.Fatalf("unexpected bindings: %s %v", out, e)
	}
	for _, count := range []string{"1", "2"} {
		out, e := invoke("profile", `{"callerId":"victim"}`)
		if e != nil || !strings.Contains(out, `"caller":"reports"`) || !strings.Contains(out, `"hasStore":true`) || !strings.Contains(out, `"visits":`+count) {
			t.Fatalf("service response: %s %v", out, e)
		}
	}
	denied("hidden", "{}", protocol.CodeCapabilityDenied)
	denied("denied", "{}", protocol.CodeCapabilityDenied)
	denied("profile", `{"nested":true}`, protocol.CodeCapabilityDenied)
	denied("profile", `{"fail":true}`, protocol.CodePluginError)
	denied("profile", `{"huge":true}`, protocol.CodeQuotaExceeded)
	func() {
		p := h.plugins[0]
		p.opMu.Lock()
		defer p.opMu.Unlock()
		denied("profile", "{}", protocol.CodeRequestCancelled)
	}()
	if _, e := h.setEnabled(setEnabledParams{PluginID: "auth"}); e != nil {
		t.Fatal(e)
	}
	denied("profile", "{}", protocol.CodePluginNotEnabled)
}

func TestScopedWorkerChecksBeforeBroker(t *testing.T) {
	scope := &plugins.Permissions{HTTPOrigins: []string{"https://auth.example.com"}, Channel: &plugins.Channel{BaseURL: "https://models.example.com/v1", Models: []string{"chat"}}}
	entry := &pluginEntry{manifest: plugins.Manifest{Permissions: scope}, load: protocol.PluginLoadRequest{API: 2, PluginID: "auth", Capabilities: []string{"channels.write", "network.http"}}}
	w := &workerClient{plugin: entry, host: &host{now: time.Now}}
	if w.invokeTimeoutFor(protocol.PluginInvokeRequest{Kind: "view"}) <= 25*time.Second {
		t.Fatal("worker supervisor cannot support polling")
	}
	for _, example := range []struct{ kind, capability, method, params string }{
		{"view", "network.http", "request", `[{"url":"https://auth.example.com.evil.org/poll"}]`},
		{"view", "network.http", "request", `[{"url":"https://auth.example.com@evil.org/poll"}]`},
		{"view", "network.http", "request", `[{"url":"http://auth.example.com/poll"}]`},
		{"view", "network.http", "request", `[{"url":"https://127.0.0.1/poll"}]`},
		{"view", "channels.write", "get", `[{}]`},
		{"service", "channels.write", "upsert", `[{"apiKey":"test"}]`},
		{"tool", "channels.write", "exchange", `[{"url":"https://auth.example.com/key"}]`},
	} {
		_, e := w.scopedCall(t.Context(), example.kind, &protocol.CapabilityCallRequest{Capability: example.capability, Method: example.method, Params: []byte(example.params)})
		if e == nil || e.Code != protocol.CodeCapabilityDenied {
			t.Fatalf("did not deny %+v: %v", example, e)
		}
	}
	entry.load.Capabilities = []string{"channels.write"}
	if _, e := w.scopedCall(t.Context(), "view", &protocol.CapabilityCallRequest{Capability: "channels.write", Method: "exchange", Params: []byte(`[{"url":"https://auth.example.com/key"}]`)}); e == nil || e.Code != protocol.CodeCapabilityDenied {
		t.Fatalf("exchange requires network: %v", e)
	}
}

func TestLateChannelWriteCannotBorrowAnotherViewInvocation(t *testing.T) {
	codec, err := protocol.NewCodec()
	if err != nil {
		t.Fatal(err)
	}
	var output bytes.Buffer
	client := workerClient{writer: protocol.NewWriter(&output), codec: codec}
	call := &protocol.Message{
		Envelope: protocol.Envelope{ID: "p-r1", Meta: protocol.Meta{RequestID: "h-r2"}},
		Payload:  &protocol.CapabilityCallRequest{Capability: "channels.write", Method: "upsert"},
	}
	if err := client.capability(t.Context(), call, "h-r3", "view"); err != nil {
		t.Fatal(err)
	}
	var response protocol.Envelope
	if err := json.Unmarshal(output.Bytes(), &response); err != nil || response.Error == nil || response.Error.Code != protocol.CodeCapabilityDenied {
		t.Fatalf("late write accepted: %s", output.Bytes())
	}
}
