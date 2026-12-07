package main

import (
	"encoding/json"
	"encoding/json/jsontext"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/oulkurt/Xtwork-v2/plugin-host/internal/protocol"
)

func TestScheduleSetCancelListCatchupAndRepeating(t *testing.T) {
	dataDir := t.TempDir()
	s := newPluginScheduler(dataDir, "sched-test")

	loc, err := time.LoadLocation("America/New_York")
	if err != nil {
		t.Fatal(err)
	}

	for i := 0; i < maxSchedulesPerPlugin; i++ {
		params, _ := json.Marshal([]any{
			fmt.Sprintf("item-%d", i),
			map[string]any{"at": "2030-01-01T10:00:00Z"},
		})
		if _, perr := s.call("set", params); perr != nil {
			t.Fatalf("set %d failed: %+v", i, perr)
		}
	}
	if _, perr := s.call("set", jsontext.Value(`["overflow",{"at":"2030-01-01T10:00:00Z"}]`)); perr == nil || perr.Code != protocol.CodeQuotaExceeded {
		t.Fatalf("expected quota_exceeded at 257th schedule, got %+v", perr)
	}

	for i := 0; i < maxSchedulesPerPlugin; i++ {
		params, _ := json.Marshal([]string{fmt.Sprintf("item-%d", i)})
		if _, perr := s.call("cancel", params); perr != nil {
			t.Fatal(perr)
		}
	}

	now := time.Date(2026, 3, 9, 15, 0, 0, 0, time.UTC)

	missedRecent := now.Add(-48 * time.Hour).Format(time.RFC3339)
	missedAncient := now.Add(-8 * 24 * time.Hour).Format(time.RFC3339)
	dstBefore := time.Date(2026, 3, 8, 6, 0, 0, 0, loc).Format(time.RFC3339)

	for _, entry := range []struct {
		id  string
		cfg map[string]any
	}{
		{"recent-once", map[string]any{"at": missedRecent, "payload": map[string]string{"k": "recent"}}},
		{"ancient-once", map[string]any{"at": missedAncient}},
		{"daily-dst", map[string]any{"at": dstBefore, "repeat": "daily"}},
		{"weekly-item", map[string]any{"at": now.Add(-2 * time.Hour).Format(time.RFC3339), "repeat": "weekly"}},
		{"monthly-item", map[string]any{"at": now.Add(-1 * time.Hour).Format(time.RFC3339), "repeat": "monthly"}},
	} {
		params, _ := json.Marshal([]any{entry.id, entry.cfg})
		if _, perr := s.call("set", params); perr != nil {
			t.Fatal(perr)
		}
	}

	sReloaded := newPluginScheduler(dataDir, "sched-test")
	due := sReloaded.takeDue(now, loc)
	if len(due) != 4 {
		t.Fatalf("expected 4 due items (ancient-once skipped, others caught up once), got %d: %+v", len(due), due)
	}
	if dueAgain := sReloaded.takeDue(now.Add(time.Second), loc); len(dueAgain) != 0 {
		t.Fatalf("expected catchup to fire only once, got %+v", dueAgain)
	}

	rawList, perr := sReloaded.call("list", jsontext.Value(`[]`))
	if perr != nil {
		t.Fatal(perr)
	}
	var remaining []scheduleEntry
	if err := json.Unmarshal(rawList, &remaining); err != nil {
		t.Fatal(err)
	}
	if len(remaining) != 3 {
		t.Fatalf("expected 3 repeating schedules remaining, got %+v", remaining)
	}
	for _, item := range remaining {
		nextAt, err := parseScheduleTime(item.At)
		if err != nil {
			t.Fatal(err)
		}
		if item.ID == "daily-dst" {
			localNext := nextAt.In(loc)
			if localNext.Hour() != 6 || localNext.Minute() != 0 {
				t.Fatalf("expected daily-dst to preserve 06:00 wall-clock in %s across DST, got %s", loc, localNext)
			}
		}
	}
}

func TestScheduleTickerAndNotifyRateLimitAndEvents(t *testing.T) {
	pluginsDir := t.TempDir()
	dataDir := t.TempDir()
	pDir := filepath.Join(pluginsDir, "sched-notifier")
	if err := os.MkdirAll(pDir, 0o700); err != nil {
		t.Fatal(err)
	}
	manifest := `{
		"id": "sched-notifier",
		"name": "Scheduler",
		"version": "1.0.0",
		"api": 2,
		"kind": "functional",
		"description": "Schedule and notify test",
		"icon": "bell",
		"worker": "worker.js",
		"capabilities": ["agent.tools", "schedule", "notify"],
		"contributes": {
			"tools": [
				{
					"name": "arm",
					"title": "Arm",
					"description": "Arm schedule and notify.",
					"inputSchema": {"type": "object", "required": ["at"], "properties": {"at": {"type": "string"}}}
				},
				{
					"name": "spam_notify",
					"title": "Spam",
					"description": "Send notification.",
					"inputSchema": {"type": "object", "required": ["title"], "properties": {"title": {"type": "string"}, "body": {"type": "string"}}}
				}
			],
			"views": [
				{"id": "main", "title": "Main", "placement": "panel", "entry": "ui/main.html"}
			]
		}
	}`
	worker := `export const tools = {
		arm: async ({ at }) => await xtwork.schedule.set("r1", { at, payload: { title: "Reminder!" } }),
		spam_notify: async ({ title, body }) => await xtwork.notify({ title, body, group: "alerts" })
	};
	export const onView = async () => {
		await xtwork.views.notify({ refresh: true });
		return { ok: true };
	};
	export const onSchedule = async (id, payload) => {
		await xtwork.notify({ id, title: payload.title, body: "Due now", group: "reminders" });
	};`
	if err := os.WriteFile(filepath.Join(pDir, "plugin.json"), []byte(manifest), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pDir, "worker.js"), []byte(worker), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(pDir, "ui"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pDir, "ui/main.html"), []byte("<html></html>"), 0o600); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var events []hostEvent
	notifyCh := make(chan notifyEventPayload, 16)
	viewsNotifyCh := make(chan map[string]any, 4)

	h, err := newHostWithOptions(pluginsDir, dataDir, "", "UTC", hostOptions{
		scheduleInterval: 20 * time.Millisecond,
		onEvent: func(event string, payload any) {
			mu.Lock()
			events = append(events, hostEvent{Event: event, Payload: payload})
			mu.Unlock()
			if event == "server.notify" {
				notifyCh <- payload.(notifyEventPayload)
			}
			if event == "server.viewsNotify" {
				viewsNotifyCh <- payload.(map[string]any)
			}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer h.close()

	past := time.Now().UTC().Add(-time.Second).Format(time.RFC3339)
	armInput, _ := json.Marshal(map[string]any{
		"name":    "sched_notifier__arm",
		"input":   map[string]string{"at": past},
		"context": map[string]string{"threadId": "t1"},
	})
	if resp := h.dispatch(t.Context(), request{Method: "tools.invoke", Params: armInput}); resp.Error != nil {
		t.Fatal(resp.Error)
	}

	select {
	case ev := <-notifyCh:
		if ev.PluginID != "sched-notifier" || ev.ID != "r1" || ev.Title != "Reminder!" || ev.Group != "reminders" {
			t.Fatalf("unexpected notify event from schedule: %+v", ev)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for background schedule notification")
	}

	if resp := h.dispatch(t.Context(), request{Method: "views.call", Params: json.RawMessage(`{"pluginId":"sched-notifier","method":"ping","input":{}}`)}); resp.Error != nil {
		t.Fatal(resp.Error)
	}
	select {
	case vEv := <-viewsNotifyCh:
		if vEv["pluginId"] != "sched-notifier" {
			t.Fatalf("unexpected viewsNotify event: %+v", vEv)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for viewsNotify event")
	}

	for i := 0; i < 9; i++ {
		params, _ := json.Marshal(map[string]any{
			"name":    "sched_notifier__spam_notify",
			"input":   map[string]string{"title": fmt.Sprintf("Alert %d", i)},
			"context": map[string]string{},
		})
		if resp := h.dispatch(t.Context(), request{Method: "tools.invoke", Params: params}); resp.Error != nil {
			t.Fatalf("notify %d failed unexpectedly: %+v", i, resp.Error)
		}
	}

	resp := h.dispatch(t.Context(), request{Method: "tools.invoke", Params: json.RawMessage(`{"name":"sched_notifier__spam_notify","input":{"title":"Over limit"},"context":{}}`)})
	if resp.Error == nil || resp.Error.Code != protocol.CodeQuotaExceeded {
		t.Fatalf("expected quota_exceeded on 11th notify in 1 minute, got %+v", resp)
	}

	if _, perr := h.plugins[0].notify.call("notify", jsontext.Value(`[{"title":""}]`)); perr == nil || perr.Code != protocol.CodeSchemaInvalid {
		t.Fatalf("expected schema_invalid for empty title, got %+v", perr)
	}
}

func TestWorkerSandboxDeniesRawAPIsAndDynamicCode(t *testing.T) {
	pluginsDir := t.TempDir()
	dataDir := t.TempDir()
	pDir := filepath.Join(pluginsDir, "sandbox-probe")
	if err := os.MkdirAll(pDir, 0o700); err != nil {
		t.Fatal(err)
	}
	manifest := `{
		"id": "sandbox-probe",
		"name": "Sandbox Probe",
		"version": "1.0.0",
		"api": 2,
		"kind": "functional",
		"description": "Probe sandbox boundaries",
		"icon": "shield",
		"worker": "worker.js",
		"capabilities": ["agent.tools"],
		"contributes": {
			"tools": [{
				"name": "probe",
				"title": "Probe",
				"description": "Check forbidden globals and dynamic code.",
				"readOnly": true,
				"inputSchema": {"type": "object", "additionalProperties": false}
			}]
		}
	}`
	worker := `export const tools = {
		probe: () => {
			let evalBlocked = false;
			try { eval("1+1"); } catch { evalBlocked = true; }
			let fnBlocked = false;
			try { new Function("return 1")(); } catch { fnBlocked = true; }
			return {
				fetch: typeof globalThis.fetch,
				require: typeof globalThis.require,
				process: typeof globalThis.process,
				fs: typeof globalThis.fs,
				xmlHttpRequest: typeof globalThis.XMLHttpRequest,
				webSocket: typeof globalThis.WebSocket,
				evalBlocked,
				fnBlocked
			};
		}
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
	defer h.close()

	resp := h.dispatch(t.Context(), request{
		Method: "tools.invoke",
		Params: json.RawMessage(`{"name":"sandbox_probe__probe","input":{},"context":{}}`),
	})
	if resp.Error != nil {
		t.Fatalf("sandbox probe failed: %+v", resp.Error)
	}
	var result struct {
		Fetch          string `json:"fetch"`
		Require        string `json:"require"`
		Process        string `json:"process"`
		FS             string `json:"fs"`
		XMLHttpRequest string `json:"xmlHttpRequest"`
		WebSocket      string `json:"webSocket"`
		EvalBlocked    bool   `json:"evalBlocked"`
		FnBlocked      bool   `json:"fnBlocked"`
	}
	if err := json.Unmarshal(resp.Result.(json.RawMessage), &result); err != nil {
		t.Fatal(err)
	}
	if result.Fetch != "undefined" || result.Require != "undefined" || result.Process != "undefined" ||
		result.FS != "undefined" || result.XMLHttpRequest != "undefined" || result.WebSocket != "undefined" {
		t.Fatalf("worker exposed forbidden raw API: %+v", result)
	}
	if !result.EvalBlocked || !result.FnBlocked {
		t.Fatalf("worker failed to block dynamic code execution: %+v", result)
	}
}

func TestAppearancePluginNeverSpawnsWorker(t *testing.T) {
	pluginsDir := t.TempDir()
	dataDir := t.TempDir()
	sourceDir := filepath.Join(t.TempDir(), "theme-src")
	if err := os.MkdirAll(sourceDir, 0o700); err != nil {
		t.Fatal(err)
	}
	manifest := `{
		"id": "mist-theme",
		"name": "Mist Theme",
		"version": "1.0.0",
		"api": 2,
		"kind": "appearance",
		"description": "Static appearance theme",
		"icon": "palette",
		"contributes": {
			"theme": {
				"id": "mist",
				"tokens": {"background": "#f5f5f5", "foreground": "#111111"}
			}
		}
	}`
	if err := os.WriteFile(filepath.Join(sourceDir, "plugin.json"), []byte(manifest), 0o600); err != nil {
		t.Fatal(err)
	}

	h, err := newHost(pluginsDir, dataDir, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	defer h.close()

	installParams, _ := json.Marshal(map[string]any{"sourceDir": sourceDir, "approveCapabilities": true})
	resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installParams})
	if resp.Error != nil {
		t.Fatalf("appearance install failed: %+v", resp.Error)
	}
	resp = h.dispatch(t.Context(), request{
		Method: "plugins.setEnabled",
		Params: json.RawMessage(`{"pluginId":"mist-theme","enabled":true,"approveCapabilities":true}`),
	})
	if resp.Error != nil {
		t.Fatalf("appearance enable failed: %+v", resp.Error)
	}
	if len(h.plugins) != 0 {
		t.Fatalf("appearance plugin must never create functional worker entries, got %d", len(h.plugins))
	}
	if len(h.appearances) != 1 || !h.appearances[0].enabled {
		t.Fatalf("expected enabled appearance entry, got %+v", h.appearances)
	}
}
