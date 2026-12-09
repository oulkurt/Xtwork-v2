package main

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oulkurt/Xtwork-v2/plugin-host/internal/plugins"
	"github.com/oulkurt/Xtwork-v2/plugin-host/internal/protocol"
)

func countChildWorkers(t *testing.T) int {
	t.Helper()
	out, err := exec.Command("ps", "-eo", "pid=,ppid=,args=").Output()
	if err != nil {
		return 0
	}
	myPID := strconv.Itoa(os.Getpid())
	count := 0
	for _, line := range strings.Split(string(out), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 3 {
			continue
		}
		if fields[1] == myPID && strings.Contains(line, " worker ") {
			count++
		}
	}
	return count
}

func setupConcurrentLocalPlugin(t *testing.T, confirmAct bool) (*host, string, string) {
	t.Helper()
	builtinsDir := t.TempDir()
	dataDir := t.TempDir()
	srcDir := filepath.Join(t.TempDir(), "race-src")
	writeTypedFunctionalPlugin(t, srcDir, functionalFixtureSpec{
		ID:           "race-plug",
		Version:      "1.0.0",
		Capabilities: []string{"agent.tools", "context"},
		Tools: []plugins.Tool{
			{
				Name:        "slow",
				Title:       "Slow",
				Description: "Sleep briefly to hold opMu.",
				InputSchema: json.RawMessage(`{"type":"object","properties":{"ms":{"type":"integer"}}}`),
				Confirm:     false,
			},
			{
				Name:        "act",
				Title:       "Act",
				Description: "Perform an action.",
				InputSchema: json.RawMessage(`{"type":"object"}`),
				Confirm:     confirmAct,
			},
		},
		Views: []plugins.View{
			{ID: "main", Title: "Main", Placement: "panel", Entry: "ui/main.html"},
		},
		ContextKinds: []plugins.ContextKind{
			{Kind: "race-plug-item", Label: "Item", Mentionable: true},
		},
		Worker: `export const tools = {
			slow: async ({ ms = 350 }) => {
				await new Promise((r) => setTimeout(r, ms));
				return { slept: ms };
			},
			act: () => ({ ran: true, v: 1 })
		};
		export const onView = (m) => ({ viewRan: m });
		export const onContext = (m) => [{ id: "1", label: m, description: "ok" }];`,
		Extras: map[string]string{"ui/main.html": "<html>ok</html>"},
	})

	h, err := newHost(builtinsDir, dataDir, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	params, _ := json.Marshal(map[string]any{"sourceDir": srcDir, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: params}); resp.Error != nil {
		t.Fatalf("install failed: %+v", resp.Error)
	}
	if resp := h.dispatch(t.Context(), request{Method: "plugins.setEnabled", Params: json.RawMessage(`{"pluginId":"race-plug","enabled":true,"approveCapabilities":true}`)}); resp.Error != nil {
		t.Fatalf("enable failed: %+v", resp.Error)
	}
	return h, dataDir, srcDir
}

func TestConcurrentInvokeViewAndContextBlockedAfterUninstall(t *testing.T) {
	cases := []struct {
		name   string
		method string
		params string
	}{
		{"tool", "tools.invoke", `{"name":"race_plug__act","input":{},"context":{}}`},
		{"view", "views.call", `{"pluginId":"race-plug","method":"ping","input":{}}`},
		{"context", "context.search", `{"pluginId":"race-plug","kind":"race-plug-item","query":"x"}`},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h, _, _ := setupConcurrentLocalPlugin(t, false)
			defer h.close()

			slowDone := make(chan response, 1)
			go func() {
				slowDone <- h.dispatch(t.Context(), request{
					Method: "tools.invoke",
					Params: json.RawMessage(`{"name":"race_plug__slow","input":{"ms":350},"context":{}}`),
				})
			}()
			time.Sleep(90 * time.Millisecond)

			uninstallDone := make(chan response, 1)
			go func() {
				uninstallDone <- h.dispatch(t.Context(), request{
					Method: "plugins.uninstall",
					Params: json.RawMessage(`{"pluginId":"race-plug"}`),
				})
			}()
			time.Sleep(70 * time.Millisecond)

			callDone := make(chan response, 1)
			go func() {
				callDone <- h.dispatch(t.Context(), request{
					Method: tc.method,
					Params: json.RawMessage(tc.params),
				})
			}()

			if sResp := <-slowDone; sResp.Error != nil {
				t.Fatalf("slow call failed: %+v", sResp.Error)
			}
			if uResp := <-uninstallDone; uResp.Error != nil {
				t.Fatalf("uninstall failed: %+v", uResp.Error)
			}
			cResp := <-callDone
			if cResp.Error == nil {
				t.Fatalf("expected queued %s after uninstall to fail, got %+v", tc.name, cResp.Result)
			}
			time.Sleep(80 * time.Millisecond)
			if leaked := countChildWorkers(t); leaked != 0 {
				t.Fatalf("expected 0 surviving worker processes after uninstall, found %d", leaked)
			}
		})
	}
}

func TestConcurrentReloadDoesNotResurrectUninstalledPlugin(t *testing.T) {
	h, dataDir, srcDir := setupConcurrentLocalPlugin(t, false)
	defer h.close()

	slowDone := make(chan response, 1)
	go func() {
		slowDone <- h.dispatch(t.Context(), request{
			Method: "tools.invoke",
			Params: json.RawMessage(`{"name":"race_plug__slow","input":{"ms":400},"context":{}}`),
		})
	}()
	time.Sleep(90 * time.Millisecond)

	uninstallDone := make(chan response, 1)
	go func() {
		uninstallDone <- h.dispatch(t.Context(), request{
			Method: "plugins.uninstall",
			Params: json.RawMessage(`{"pluginId":"race-plug"}`),
		})
	}()
	time.Sleep(70 * time.Millisecond)

	reloadDone := make(chan response, 1)
	go func() {
		params, _ := json.Marshal(map[string]any{"pluginId": "race-plug", "sourceDir": srcDir})
		reloadDone <- h.dispatch(t.Context(), request{Method: "plugins.reload", Params: params})
	}()

	if sResp := <-slowDone; sResp.Error != nil {
		t.Fatalf("slow call failed: %+v", sResp.Error)
	}
	if uResp := <-uninstallDone; uResp.Error != nil {
		t.Fatalf("uninstall failed: %+v", uResp.Error)
	}
	rResp := <-reloadDone
	if rResp.Error == nil || rResp.Error.Code != protocol.CodePathUnresolved {
		t.Fatalf("expected path_unresolved from reload racing uninstall, got %+v", rResp)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "installed", "race-plug")); !os.IsNotExist(err) {
		t.Fatal("uninstalled plugin directory was resurrected on disk")
	}
}

func TestConcurrentReloadConfirmUpgradeBlocksInFlightUnapprovedInvoke(t *testing.T) {
	h, _, _ := setupConcurrentLocalPlugin(t, false)
	defer h.close()

	v2Dir := filepath.Join(t.TempDir(), "race-v2")
	writeTypedFunctionalPlugin(t, v2Dir, functionalFixtureSpec{
		ID:           "race-plug",
		Version:      "2.0.0",
		Capabilities: []string{"agent.tools", "context"},
		Tools: []plugins.Tool{
			{
				Name:        "slow",
				Title:       "Slow",
				Description: "Sleep briefly.",
				InputSchema: json.RawMessage(`{"type":"object","properties":{"ms":{"type":"integer"}}}`),
				Confirm:     false,
			},
			{
				Name:        "act",
				Title:       "Act",
				Description: "Perform confirmed action.",
				InputSchema: json.RawMessage(`{"type":"object"}`),
				Confirm:     true,
			},
		},
		Views: []plugins.View{
			{ID: "main", Title: "Main", Placement: "panel", Entry: "ui/main.html"},
		},
		ContextKinds: []plugins.ContextKind{
			{Kind: "race-plug-item", Label: "Item", Mentionable: true},
		},
		Worker: `export const tools = {
			slow: async ({ ms = 50 }) => {
				await new Promise((r) => setTimeout(r, ms));
				return { slept: ms };
			},
			act: () => ({ ran: true, v: 2 })
		};
		export const onView = (m) => ({ viewRan: m });
		export const onContext = (m) => [{ id: "1", label: m, description: "ok" }];`,
		Extras: map[string]string{"ui/main.html": "<html>v2</html>"},
	})

	slowDone := make(chan response, 1)
	go func() {
		slowDone <- h.dispatch(t.Context(), request{
			Method: "tools.invoke",
			Params: json.RawMessage(`{"name":"race_plug__slow","input":{"ms":400},"context":{}}`),
		})
	}()
	time.Sleep(90 * time.Millisecond)

	reloadDone := make(chan response, 1)
	go func() {
		params, _ := json.Marshal(map[string]any{"pluginId": "race-plug", "sourceDir": v2Dir})
		reloadDone <- h.dispatch(t.Context(), request{Method: "plugins.reload", Params: params})
	}()
	time.Sleep(110 * time.Millisecond)

	actDone := make(chan response, 1)
	go func() {
		actDone <- h.dispatch(t.Context(), request{
			Method: "tools.invoke",
			Params: json.RawMessage(`{"name":"race_plug__act","input":{},"context":{},"approved":false}`),
		})
	}()

	if sResp := <-slowDone; sResp.Error != nil {
		t.Fatalf("slow call failed: %+v", sResp.Error)
	}
	if rResp := <-reloadDone; rResp.Error != nil {
		t.Fatalf("reload failed: %+v", rResp.Error)
	}
	aResp := <-actDone
	if aResp.Error == nil || aResp.Error.Code != protocol.CodeCapabilityDenied {
		t.Fatalf("expected capability_denied after confirm upgrade, got %+v", aResp)
	}
}

func TestConcurrentLifecycleStressNoDeadlockOrRace(t *testing.T) {
	h, _, srcDir := setupConcurrentLocalPlugin(t, false)
	defer h.close()

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()

	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			for j := 0; j < 4; j++ {
				switch (idx + j) % 5 {
				case 0:
					h.dispatch(ctx, request{Method: "tools.invoke", Params: json.RawMessage(`{"name":"race_plug__act","input":{},"context":{}}`)})
				case 1:
					h.dispatch(ctx, request{Method: "views.call", Params: json.RawMessage(`{"pluginId":"race-plug","method":"ping","input":{}}`)})
				case 2:
					h.dispatch(ctx, request{Method: "context.search", Params: json.RawMessage(`{"query":"x","pluginId":"race-plug"}`)})
				case 3:
					h.dispatch(ctx, request{Method: "plugins.setEnabled", Params: json.RawMessage(`{"pluginId":"race-plug","enabled":true,"approveCapabilities":true}`)})
				case 4:
					params, _ := json.Marshal(map[string]any{"pluginId": "race-plug", "sourceDir": srcDir})
					h.dispatch(ctx, request{Method: "plugins.reload", Params: params})
				}
			}
		}(i)
	}

	done := make(chan struct{})
	go func() {
		wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("deadlock detected during concurrent lifecycle stress test")
	}
}

func setupScheduleRacePlugin(t *testing.T, opts hostOptions) (*host, string, string) {
	t.Helper()
	builtinsDir := t.TempDir()
	dataDir := t.TempDir()
	srcDir := filepath.Join(t.TempDir(), "sched-src")
	writeTypedFunctionalPlugin(t, srcDir, functionalFixtureSpec{
		ID:           "sched-plug",
		Version:      "1.0.0",
		Capabilities: []string{"schedule", "storage"},
		Worker: `export const onSchedule = async (id, payload) => {
			await xtwork.storage.set("fired:" + id, { payload, v: 1 });
			return { fired: id };
		};`,
	})

	h, err := newHostWithOptions(builtinsDir, dataDir, "", "UTC", opts)
	if err != nil {
		t.Fatal(err)
	}
	params, _ := json.Marshal(map[string]any{"sourceDir": srcDir, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: params}); resp.Error != nil {
		t.Fatalf("install failed: %+v", resp.Error)
	}
	if resp := h.dispatch(t.Context(), request{Method: "plugins.setEnabled", Params: json.RawMessage(`{"pluginId":"sched-plug","enabled":true,"approveCapabilities":true}`)}); resp.Error != nil {
		t.Fatalf("enable failed: %+v", resp.Error)
	}
	dueAt := time.Date(2030, 1, 1, 9, 0, 0, 0, time.UTC).Format(time.RFC3339Nano)
	h.mu.Lock()
	plug := h.findFunctionalLocked("sched-plug")
	h.mu.Unlock()
	if plug == nil || plug.schedule == nil {
		t.Fatal("expected sched-plug scheduler")
	}
	setParams, err := json.Marshal([]any{"job-1", map[string]any{"at": dueAt, "payload": map[string]any{"n": 1}}})
	if err != nil {
		t.Fatal(err)
	}
	if _, perr := plug.schedule.call("set", setParams); perr != nil {
		t.Fatalf("schedule set failed: %+v", perr)
	}
	return h, dataDir, srcDir
}

func TestConcurrentScheduleUninstallDoesNotResurrectDataDir(t *testing.T) {
	entered := make(chan struct{})
	release := make(chan struct{})
	var once sync.Once
	now := time.Date(2030, 1, 1, 9, 5, 0, 0, time.UTC)
	h, dataDir, _ := setupScheduleRacePlugin(t, hostOptions{
		scheduleInterval: time.Hour,
		now:              func() time.Time { return now },
		beforeOpLock: func(op string) {
			if op == "scheduleTakeDue" {
				once.Do(func() {
					close(entered)
					<-release
				})
			}
		},
	})
	defer h.close()

	schedDone := make(chan struct{})
	go func() {
		h.runSchedules(t.Context())
		close(schedDone)
	}()
	<-entered

	uResp := h.dispatch(t.Context(), request{
		Method: "plugins.uninstall",
		Params: json.RawMessage(`{"pluginId":"sched-plug","deleteData":true}`),
	})
	if uResp.Error != nil {
		t.Fatalf("uninstall failed: %+v", uResp.Error)
	}
	close(release)
	<-schedDone

	if _, err := os.Stat(filepath.Join(dataDir, "sched-plug")); !os.IsNotExist(err) {
		t.Fatalf("expected uninstalled plugin data directory to remain deleted, stat err=%v", err)
	}
	if leaked := countChildWorkers(t); leaked != 0 {
		t.Fatalf("expected 0 surviving worker processes, found %d", leaked)
	}
}

func TestConcurrentScheduleRevokeBlocksFireAndSnapshotsID(t *testing.T) {
	entered := make(chan struct{})
	release := make(chan struct{})
	var once sync.Once
	now := time.Date(2030, 1, 1, 9, 5, 0, 0, time.UTC)
	h, dataDir, _ := setupScheduleRacePlugin(t, hostOptions{
		scheduleInterval: time.Hour,
		now:              func() time.Time { return now },
		beforeOpLock: func(op string) {
			if op == "invoke" {
				once.Do(func() {
					close(entered)
					<-release
				})
			}
		},
	})
	defer h.close()

	v2Dir := filepath.Join(t.TempDir(), "sched-v2")
	writeTypedFunctionalPlugin(t, v2Dir, functionalFixtureSpec{
		ID:           "sched-plug",
		Version:      "2.0.0",
		Capabilities: []string{"storage"},
		Worker:       `export {};`,
	})

	schedDone := make(chan struct{})
	go func() {
		h.runSchedules(t.Context())
		close(schedDone)
	}()
	<-entered

	reloadParams, _ := json.Marshal(map[string]any{"pluginId": "sched-plug", "sourceDir": v2Dir})
	if rResp := h.dispatch(t.Context(), request{Method: "plugins.reload", Params: reloadParams}); rResp.Error != nil {
		t.Fatalf("reload failed: %+v", rResp.Error)
	}
	close(release)
	<-schedDone

	if _, err := os.Stat(filepath.Join(dataDir, "sched-plug", "storage.json")); !os.IsNotExist(err) {
		t.Fatalf("expected schedule not to invoke worker after capability revocation, storage stat err=%v", err)
	}
	auditResp := h.dispatch(t.Context(), request{Method: "plugins.audit", Params: json.RawMessage(`{"pluginId":"sched-plug","limit":10}`)})
	records, ok := auditResp.Result.([]auditRecord)
	if !ok || len(records) == 0 {
		t.Fatalf("expected schedule audit record, got %+v", auditResp)
	}
	if records[0].PluginID != "sched-plug" || records[0].OK || records[0].Error != string(protocol.CodeCapabilityDenied) {
		t.Fatalf("expected capability_denied audit record for sched-plug, got %+v", records[0])
	}
}

func TestConcurrentViewCallByNameRechecksToolAndSchemaOnReload(t *testing.T) {
	cases := []struct {
		name     string
		v2Tools  []plugins.Tool
		wantCode protocol.Code
	}{
		{
			name: "schema_tightened",
			v2Tools: []plugins.Tool{
				{
					Name:        "act",
					Title:       "Act",
					Description: "Require token in v2.",
					InputSchema: json.RawMessage(`{"type":"object","required":["token"],"properties":{"token":{"type":"string"}}}`),
				},
			},
			wantCode: protocol.CodeSchemaInvalid,
		},
		{
			name:     "tool_removed",
			v2Tools:  []plugins.Tool{},
			wantCode: protocol.CodePluginNotEnabled,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			entered := make(chan struct{})
			release := make(chan struct{})
			var once sync.Once
			builtinsDir := t.TempDir()
			dataDir := t.TempDir()
			srcDir := filepath.Join(t.TempDir(), "view-src")
			writeTypedFunctionalPlugin(t, srcDir, functionalFixtureSpec{
				ID:           "view-plug",
				Version:      "1.0.0",
				Capabilities: []string{"agent.tools"},
				Tools: []plugins.Tool{
					{
						Name:        "act",
						Title:       "Act",
						Description: "Allow empty object in v1.",
						InputSchema: json.RawMessage(`{"type":"object"}`),
					},
				},
				Views: []plugins.View{
					{ID: "main", Title: "Main", Placement: "panel", Entry: "ui/main.html"},
				},
				Worker: `export const tools = { act: () => ({ v: 1 }) };
					export const onView = (m) => ({ v: 1, m });`,
				Extras: map[string]string{"ui/main.html": "<html>v1</html>"},
			})

			v2Worker := `export const onView = (m) => ({ v: 2, m });`
			if len(tc.v2Tools) > 0 {
				v2Worker = `export const tools = { act: () => ({ v: 2 }) };
					export const onView = (m) => ({ v: 2, m });`
			}
			v2Dir := filepath.Join(t.TempDir(), "view-v2")
			writeTypedFunctionalPlugin(t, v2Dir, functionalFixtureSpec{
				ID:           "view-plug",
				Version:      "2.0.0",
				Capabilities: []string{"agent.tools"},
				Tools:        tc.v2Tools,
				Views: []plugins.View{
					{ID: "main", Title: "Main", Placement: "panel", Entry: "ui/main.html"},
				},
				Worker: v2Worker,
				Extras: map[string]string{"ui/main.html": "<html>v2</html>"},
			})

			h, err := newHostWithOptions(builtinsDir, dataDir, "", "UTC", hostOptions{
				scheduleInterval: time.Hour,
				beforeOpLock: func(op string) {
					if op == "invoke" {
						once.Do(func() {
							close(entered)
							<-release
						})
					}
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			defer h.close()

			installParams, _ := json.Marshal(map[string]any{"sourceDir": srcDir, "approveCapabilities": true})
			if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installParams}); resp.Error != nil {
				t.Fatalf("install failed: %+v", resp.Error)
			}

			callDone := make(chan response, 1)
			go func() {
				callDone <- h.dispatch(t.Context(), request{
					Method: "views.call",
					Params: json.RawMessage(`{"name":"view_plug__act","input":{}}`),
				})
			}()
			<-entered

			reloadParams, _ := json.Marshal(map[string]any{"pluginId": "view-plug", "sourceDir": v2Dir})
			if rResp := h.dispatch(t.Context(), request{Method: "plugins.reload", Params: reloadParams}); rResp.Error != nil {
				t.Fatalf("reload failed: %+v", rResp.Error)
			}
			close(release)

			cResp := <-callDone
			if cResp.Error == nil || cResp.Error.Code != tc.wantCode {
				t.Fatalf("expected %s for %s, got %+v", tc.wantCode, tc.name, cResp)
			}
		})
	}
}

func TestConcurrentUninstallHoldsIDUntilCleanupAndGuardsAppearanceSetEnabled(t *testing.T) {
	t.Run("functional_reinstall_blocked_until_cleanup_finishes", func(t *testing.T) {
		inCleanup := make(chan struct{})
		releaseCleanup := make(chan struct{})
		var once sync.Once
		builtinsDir := t.TempDir()
		dataDir := t.TempDir()
		srcDir := filepath.Join(t.TempDir(), "reinstall-src")
		writeTypedFunctionalPlugin(t, srcDir, functionalFixtureSpec{
			ID:           "reinstall-plug",
			Version:      "1.0.0",
			Capabilities: []string{"storage"},
			Worker:       `export const onView = () => ({ ok: true });`,
		})

		h, err := newHostWithOptions(builtinsDir, dataDir, "", "UTC", hostOptions{
			scheduleInterval: time.Hour,
			onUninstallCleanup: func(pluginID string) {
				if pluginID == "reinstall-plug" {
					once.Do(func() {
						close(inCleanup)
						<-releaseCleanup
					})
				}
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		defer h.close()

		installParams, _ := json.Marshal(map[string]any{"sourceDir": srcDir, "approveCapabilities": true})
		if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installParams}); resp.Error != nil {
			t.Fatalf("initial install failed: %+v", resp.Error)
		}
		plugDataDir := filepath.Join(dataDir, "reinstall-plug")
		if err := os.MkdirAll(plugDataDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(plugDataDir, "old.txt"), []byte("old"), 0o600); err != nil {
			t.Fatal(err)
		}

		uninstallDone := make(chan response, 1)
		go func() {
			uninstallDone <- h.dispatch(t.Context(), request{
				Method: "plugins.uninstall",
				Params: json.RawMessage(`{"pluginId":"reinstall-plug","deleteData":true}`),
			})
		}()
		<-inCleanup

		listResp := h.dispatch(t.Context(), request{Method: "plugins.list"})
		if snaps, ok := listResp.Result.([]pluginSnapshot); !ok || len(snaps) != 0 {
			t.Fatalf("expected uninstalling plugin hidden from plugins.list, got %+v", listResp.Result)
		}
		racingInstall := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installParams})
		if racingInstall.Error == nil {
			t.Fatalf("expected reinstall during uninstall cleanup to be rejected, got %+v", racingInstall.Result)
		}

		close(releaseCleanup)
		if uResp := <-uninstallDone; uResp.Error != nil {
			t.Fatalf("uninstall failed: %+v", uResp.Error)
		}
		if _, err := os.Stat(plugDataDir); !os.IsNotExist(err) {
			t.Fatalf("expected old data dir removed, stat err=%v", err)
		}
		if postInstall := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installParams}); postInstall.Error != nil {
			t.Fatalf("expected reinstall after uninstall completion to succeed, got %+v", postInstall.Error)
		}
	})

	t.Run("appearance_setEnabled_blocked_during_uninstall", func(t *testing.T) {
		inCleanup := make(chan struct{})
		releaseCleanup := make(chan struct{})
		var once sync.Once
		builtinsDir := t.TempDir()
		dataDir := t.TempDir()
		appDir := filepath.Join(t.TempDir(), "mist-theme")
		if err := os.MkdirAll(appDir, 0o700); err != nil {
			t.Fatal(err)
		}
		manifest := `{"id":"mist-theme","name":"Mist Theme","version":"1.0.0","api":2,"kind":"appearance","description":"Static theme","icon":"palette","contributes":{"theme":{"id":"mist","tokens":{"background":"#f5f5f5","foreground":"#111111"}}}}`
		if err := os.WriteFile(filepath.Join(appDir, "plugin.json"), []byte(manifest), 0o600); err != nil {
			t.Fatal(err)
		}

		h, err := newHostWithOptions(builtinsDir, dataDir, "", "UTC", hostOptions{
			scheduleInterval: time.Hour,
			onUninstallCleanup: func(pluginID string) {
				if pluginID == "mist-theme" {
					once.Do(func() {
						close(inCleanup)
						<-releaseCleanup
					})
				}
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		defer h.close()

		installParams, _ := json.Marshal(map[string]any{"sourceDir": appDir})
		if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installParams}); resp.Error != nil {
			t.Fatalf("appearance install failed: %+v", resp.Error)
		}

		uninstallDone := make(chan response, 1)
		go func() {
			uninstallDone <- h.dispatch(t.Context(), request{
				Method: "plugins.uninstall",
				Params: json.RawMessage(`{"pluginId":"mist-theme","deleteData":true}`),
			})
		}()
		<-inCleanup

		setEnabledDone := make(chan response, 1)
		go func() {
			setEnabledDone <- h.dispatch(t.Context(), request{
				Method: "plugins.setEnabled",
				Params: json.RawMessage(`{"pluginId":"mist-theme","enabled":true}`),
			})
		}()
		time.Sleep(30 * time.Millisecond)
		close(releaseCleanup)

		if uResp := <-uninstallDone; uResp.Error != nil {
			t.Fatalf("appearance uninstall failed: %+v", uResp.Error)
		}
		seResp := <-setEnabledDone
		if seResp.Error == nil || seResp.Error.Code != protocol.CodePathUnresolved {
			t.Fatalf("expected path_unresolved for appearance setEnabled racing uninstall, got %+v", seResp)
		}
		reg, err := loadRegistry(dataDir)
		if err != nil {
			t.Fatal(err)
		}
		if _, exists := reg.Plugins["mist-theme"]; exists {
			t.Fatalf("uninstalled appearance plugin persisted in registry: %+v", reg.Plugins)
		}
	})
}
