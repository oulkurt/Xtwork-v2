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
