package main

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oulkurt/Xtwork-v2/plugin-host/internal/plugins"
	"github.com/oulkurt/Xtwork-v2/plugin-host/internal/protocol"
)

func TestMain(m *testing.M) {
	if len(os.Args) == 3 && os.Args[1] == "worker" {
		if err := run(os.Args[1:]); err != nil {
			os.Exit(1)
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func TestTodoToolsAndViewSharePersistentStorage(t *testing.T) {
	plugins, err := filepath.Abs("../plugins")
	if err != nil {
		t.Fatal(err)
	}
	data := t.TempDir()
	openHost := func(disabled string) *host {
		t.Helper()
		h, err := newHost(plugins, data, disabled, "UTC")
		if err != nil {
			t.Fatal(err)
		}
		return h
	}
	invoke := func(h *host, method, input string) response {
		t.Helper()
		return h.dispatch(t.Context(), request{Method: method, Params: json.RawMessage(input)})
	}
	query := `{"name":"todo__list","input":{}}`
	create := `{"name":"todo__create","input":{"title":"Check the plugin"},"context":{"threadId":"thread-a"}}`
	first := openHost("")
	created := invoke(first, "tools.invoke", create)
	first.close()
	if created.Error != nil {
		t.Fatal(created.Error)
	}

	reopened := openHost("")
	defer reopened.close()
	listed := invoke(reopened, "views.call", query)
	if listed.Error != nil {
		t.Fatal(listed.Error)
	}
	var result struct {
		Total int `json:"total"`
		Items []struct {
			Title          string `json:"title"`
			SourceThreadID string `json:"sourceThreadId"`
		} `json:"items"`
	}
	if err := json.Unmarshal(listed.Result.(json.RawMessage), &result); err != nil {
		t.Fatal(err)
	}
	if result.Total != 1 || len(result.Items) != 1 || result.Items[0].Title != "Check the plugin" || result.Items[0].SourceThreadID != "thread-a" {
		t.Fatalf("view did not read the persisted tool result: %+v", result)
	}

	disabled := openHost("todo")
	defer disabled.close()
	catalog := disabled.dispatch(t.Context(), request{Method: "tools.list"}).Result.([]toolDescriptor)
	for _, tool := range catalog {
		if strings.HasPrefix(tool.Name, "todo__") || strings.HasPrefix(tool.Name, "obsidian__") {
			t.Fatalf("disabled plugin was advertised: %+v", tool)
		}
	}
	for _, method := range []string{"tools.invoke", "views.call"} {
		if got := invoke(disabled, method, query); got.Error == nil || got.Error.Code != "plugin_not_enabled" {
			t.Fatalf("disabled plugin accepted %s: %+v", method, got)
		}
	}
}

func TestTodoViewCanLoadPastFirstPage(t *testing.T) {
	plugins, err := filepath.Abs("../plugins")
	if err != nil {
		t.Fatal(err)
	}
	h, err := newHost(plugins, t.TempDir(), "", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	defer h.close()
	for i := 1; i <= 51; i++ {
		create := fmt.Sprintf(`{"name":"todo__create","input":{"title":"Todo %d"}}`, i)
		result := h.dispatch(t.Context(), request{Method: "tools.invoke", Params: json.RawMessage(create)})
		if result.Error != nil {
			t.Fatal(result.Error)
		}
	}
	seen := make(map[string]bool, 51)
	for i, wantCount := range []int{50, 1} {
		query := fmt.Sprintf(`{"name":"todo__list","input":{"offset":%d}}`, i*50)
		result := h.dispatch(t.Context(), request{Method: "views.call", Params: json.RawMessage(query)})
		if result.Error != nil {
			t.Fatal(result.Error)
		}
		var page struct {
			Items      []struct{ Title string } `json:"items"`
			NextOffset *int                     `json:"nextOffset"`
		}
		if err := json.Unmarshal(result.Result.(json.RawMessage), &page); err != nil {
			t.Fatal(err)
		}
		if len(page.Items) != wantCount || (i == 0 && (page.NextOffset == nil || *page.NextOffset != 50)) ||
			(i == 1 && page.NextOffset != nil) {
			t.Fatalf("unexpected page %d: %+v", i+1, page)
		}
		for _, item := range page.Items {
			if seen[item.Title] {
				t.Fatalf("duplicate item %q across pages", item.Title)
			}
			seen[item.Title] = true
		}
	}
}

func TestTodoViewMutationsShareToolStorage(t *testing.T) {
	plugins, err := filepath.Abs("../plugins")
	if err != nil {
		t.Fatal(err)
	}
	h, err := newHost(plugins, t.TempDir(), "", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	defer h.close()

	call := func(method, params string) json.RawMessage {
		t.Helper()
		result := h.dispatch(t.Context(), request{Method: method, Params: json.RawMessage(params)})
		if result.Error != nil {
			t.Fatal(result.Error)
		}
		return result.Result.(json.RawMessage)
	}
	created := call("tools.invoke", `{"name":"todo__create","input":{"title":"Draft","due":"2030-01-01"}}`)
	var item struct {
		ID    string `json:"id"`
		Title string `json:"title"`
		Done  bool   `json:"done"`
	}
	if err := json.Unmarshal(created, &item); err != nil {
		t.Fatal(err)
	}
	if item.ID == "" || item.Title != "Draft" || item.Done {
		t.Fatalf("unexpected created todo: %+v", item)
	}

	timed := fmt.Sprintf(`{"name":"todo__update","input":{"id":%q,"time":"09:30"}}`, item.ID)
	var timedResult struct {
		Time string `json:"time"`
	}
	if err := json.Unmarshal(call("views.call", timed), &timedResult); err != nil {
		t.Fatal(err)
	}
	if timedResult.Time != "09:30" {
		t.Fatalf("time-only update was not applied: %+v", timedResult)
	}
	updated := fmt.Sprintf(`{"name":"todo__update","input":{"id":%q,"title":"Shipped","due":""}}`, item.ID)
	var cleared struct {
		Due  string `json:"due"`
		Time string `json:"time"`
	}
	if err := json.Unmarshal(call("views.call", updated), &cleared); err != nil {
		t.Fatal(err)
	}
	if cleared.Due != "" || cleared.Time != "" {
		t.Fatalf("clearing due did not clear time: %+v", cleared)
	}
	invalid := fmt.Sprintf(`{"name":"todo__update","input":{"id":%q,"time":"09:30"}}`, item.ID)
	if result := h.dispatch(t.Context(), request{Method: "views.call", Params: json.RawMessage(invalid)}); result.Error == nil {
		t.Fatal("time without due was accepted")
	}
	completed := fmt.Sprintf(`{"name":"todo__complete","input":{"id":%q}}`, item.ID)
	var done struct {
		Done   bool   `json:"done"`
		DoneAt string `json:"doneAt"`
	}
	if err := json.Unmarshal(call("views.call", completed), &done); err != nil {
		t.Fatal(err)
	}
	if !done.Done || done.DoneAt == "" {
		t.Fatalf("todo was not completed: %+v", done)
	}
	reopened := fmt.Sprintf(`{"name":"todo__complete","input":{"id":%q,"done":false}}`, item.ID)
	var open struct {
		Done   bool   `json:"done"`
		DoneAt string `json:"doneAt"`
	}
	if err := json.Unmarshal(call("views.call", reopened), &open); err != nil {
		t.Fatal(err)
	}
	if open.Done || open.DoneAt != "" {
		t.Fatalf("todo was not reopened: %+v", open)
	}
	call("views.call", completed)
	listed := call("views.call", `{"name":"todo__list","input":{"filter":"done"}}`)
	var page struct {
		Total int `json:"total"`
		Items []struct {
			Title string `json:"title"`
			Due   string `json:"due"`
		} `json:"items"`
	}
	if err := json.Unmarshal(listed, &page); err != nil {
		t.Fatal(err)
	}
	if page.Total != 1 || len(page.Items) != 1 || page.Items[0].Title != "Shipped" || page.Items[0].Due != "" {
		t.Fatalf("mutation was not visible in done list: %+v", page)
	}
	deleted := fmt.Sprintf(`{"name":"todo__delete","input":{"id":%q}}`, item.ID)
	var deletion struct {
		Deleted bool `json:"deleted"`
	}
	if err := json.Unmarshal(call("views.call", deleted), &deletion); err != nil {
		t.Fatal(err)
	}
	if !deletion.Deleted {
		t.Fatalf("todo was not deleted: %+v", deletion)
	}
	var afterDelete struct {
		Total int               `json:"total"`
		Items []json.RawMessage `json:"items"`
	}
	if err := json.Unmarshal(call("views.call", `{"name":"todo__list","input":{"filter":"done"}}`), &afterDelete); err != nil {
		t.Fatal(err)
	}
	if afterDelete.Total != 0 || len(afterDelete.Items) != 0 {
		t.Fatalf("deleted todo remained in storage: %+v", afterDelete)
	}
}

func TestTodoSearchAndUndoCreation(t *testing.T) {
	plugins, err := filepath.Abs("../plugins")
	if err != nil {
		t.Fatal(err)
	}
	h, err := newHost(plugins, t.TempDir(), "", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	defer h.close()

	call := func(method, params string, target any) {
		t.Helper()
		result := h.dispatch(t.Context(), request{Method: method, Params: json.RawMessage(params)})
		if result.Error != nil {
			t.Fatal(result.Error)
		}
		if err := json.Unmarshal(result.Result.(json.RawMessage), target); err != nil {
			t.Fatal(err)
		}
	}
	type todo struct {
		ID        string `json:"id"`
		CreatedAt string `json:"createdAt"`
	}
	createInput := func(title string) string {
		return fmt.Sprintf(`{"name":"todo__create","input":{"title":%q},"context":{"threadId":"thread-a","operationKey":%q}}`, title, strings.ReplaceAll(strings.ToLower(title), " ", "-"))
	}
	create := func(title string) todo {
		t.Helper()
		var item todo
		call("tools.invoke", createInput(title), &item)
		return item
	}
	undo := func(item todo) bool {
		t.Helper()
		var result struct {
			Deleted bool `json:"deleted"`
		}
		call("views.call", fmt.Sprintf(`{"name":"todo__delete","input":{"id":%q,"undoCreatedAt":%q}}`, item.ID, item.CreatedAt), &result)
		return result.Deleted
	}

	original := create("Quarterly report")
	changed := create("Send slides")
	var page struct {
		Items []todo `json:"items"`
	}
	call("views.call", `{"name":"todo__list","input":{"query":"REPORT"}}`, &page)
	if len(page.Items) != 1 || page.Items[0].ID != original.ID {
		t.Fatalf("unexpected title search results: %+v", page.Items)
	}
	var completed todo
	call("views.call", fmt.Sprintf(`{"name":"todo__complete","input":{"id":%q}}`, changed.ID), &completed)
	if undo(changed) {
		t.Fatal("undo removed a todo that had already changed")
	}
	call("tools.invoke", fmt.Sprintf(`{"name":"todo__list","input":{"id":%q}}`, changed.ID), &page)
	if len(page.Items) != 1 || page.Items[0].ID != changed.ID {
		t.Fatal("completed todo could not be read by reference")
	}
	if !undo(original) || !undo(original) {
		t.Fatal("undo did not succeed on an unchanged todo and its retry")
	}
	var replay struct {
		Undone bool `json:"undone"`
	}
	call("tools.invoke", createInput("Quarterly report"), &replay)
	if !replay.Undone {
		t.Fatal("replayed creation restored a todo that the user undid")
	}
	call("tools.invoke", fmt.Sprintf(`{"name":"todo__list","input":{"id":%q}}`, original.ID), &page)
	if len(page.Items) != 0 {
		t.Fatalf("undone todo remained: %+v", page.Items)
	}
}

func TestRepeatedThreadToolInvocationIsIdempotent(t *testing.T) {
	plugins, err := filepath.Abs("../plugins")
	if err != nil {
		t.Fatal(err)
	}
	data := t.TempDir()
	h, err := newHost(plugins, data, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}

	create := func(h *host, key string) string {
		t.Helper()
		params := fmt.Sprintf(`{"name":"todo__create","input":{"title":"Same title"},"context":{"threadId":"thread-retry","operationKey":%q}}`, key)
		result := h.dispatch(t.Context(), request{Method: "tools.invoke", Params: json.RawMessage(params)})
		if result.Error != nil {
			t.Fatal(result.Error)
		}
		return string(result.Result.(json.RawMessage))
	}
	first := create(h, "request-one")
	h.close()

	h, err = newHost(plugins, data, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	defer h.close()
	if got := create(h, "request-one"); got != first {
		t.Fatalf("retry returned a different todo: %s", got)
	}
	if got := create(h, "request-two"); got == first {
		t.Fatal("a new request reused the first todo")
	}
	result := h.dispatch(t.Context(), request{
		Method: "tools.invoke",
		Params: json.RawMessage(`{"name":"todo__list","input":{"limit":10}}`),
	})
	if result.Error != nil {
		t.Fatal(result.Error)
	}
	var listed struct {
		Total int `json:"total"`
	}
	if err := json.Unmarshal(result.Result.(json.RawMessage), &listed); err != nil {
		t.Fatal(err)
	}
	if listed.Total != 2 {
		t.Fatalf("expected two todos after three calls, got %d", listed.Total)
	}
	stored, err := os.ReadFile(filepath.Join(data, "todo", "storage.json"))
	if err != nil {
		t.Fatal(err)
	}
	var entries map[string]json.RawMessage
	if err := json.Unmarshal(stored, &entries); err != nil {
		t.Fatal(err)
	}
	if len(entries) != 2 {
		t.Fatalf("expected one storage entry per todo, got %d entries", len(entries))
	}
}

func TestPluginCanContributeToolsWithoutViews(t *testing.T) {
	plugins := t.TempDir()
	dir := filepath.Join(plugins, "test-tools")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	for name, contents := range map[string]string{
		"plugin.json": `{
			"id": "test-tools",
			"name": "Test tools",
			"version": "1.0.0",
			"api": 1,
			"description": "Sample tool plugin",
			"icon": "plugin-addon-puzzle",
			"worker": "worker.js",
			"capabilities": ["agent.tools"],
			"contributes": {"tools": [{
				"name": "echo",
				"title": "Echo",
				"description": "Echo text.",
				"inputSchema": {"type": "object", "required": ["text"], "properties": {"text": {"type": "string"}}}
			}]}
		}`,
		"worker.js": `export const tools = { echo: ({ text }, context) => ({ text, threadId: context.threadId }) };`,
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(contents), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	h, err := newHost(plugins, t.TempDir(), "", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	defer h.close()
	catalog := h.dispatch(t.Context(), request{Method: "tools.list"}).Result.([]toolDescriptor)
	if len(catalog) != 1 || catalog[0].Name != "test_tools__echo" {
		t.Fatalf("unexpected tool catalog: %+v", catalog)
	}
	call := request{Method: "tools.invoke", Params: json.RawMessage(`{"name":"test_tools__echo","input":{"text":"hello"},"context":{"threadId":"thread-echo"}}`)}
	result := h.dispatch(t.Context(), call)
	if result.Error != nil || string(result.Result.(json.RawMessage)) != `{"text":"hello","threadId":"thread-echo"}` {
		t.Fatalf("unexpected echo response: %+v", result)
	}
	call.Method = "views.call"
	if result := h.dispatch(t.Context(), call); result.Error == nil || result.Error.Code != "plugin_not_enabled" {
		t.Fatalf("tool-only plugin accepted a view call: %+v", result)
	}
}

func TestAppearancePluginRegistersWithoutWorker(t *testing.T) {
	plugins := t.TempDir()
	dir := filepath.Join(plugins, "paper-dark")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	manifest := `{
		"id":"paper-dark",
		"name":"Paper dark",
		"version":"1.0.0",
		"api":2,
		"kind":"appearance",
		"description":"Static theme",
		"icon":"palette",
		"contributes":{"theme":{"id":"paper-dark","tokens":{"background":"#101010","foreground":"#f7f7f7"}}}
	}`
	if err := os.WriteFile(filepath.Join(dir, "plugin.json"), []byte(manifest), 0o600); err != nil {
		t.Fatal(err)
	}
	h, err := newHost(plugins, t.TempDir(), "", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	defer h.close()
	snapshots, ok := h.dispatch(t.Context(), request{Method: "plugins.list"}).Result.([]pluginSnapshot)
	if !ok || len(snapshots) != 1 {
		t.Fatalf("unexpected plugin snapshots: %+v", snapshots)
	}
	if snapshots[0].Kind != "appearance" || snapshots[0].Theme == nil {
		t.Fatalf("unexpected appearance snapshot: %+v", snapshots[0])
	}
	if len(h.plugins) != 0 {
		t.Fatalf("appearance plugin started a functional runtime: %+v", h.plugins)
	}
}

func TestBuiltinTodoCalendarAndObsidianIntegration(t *testing.T) {
	pluginsDir, err := filepath.Abs("../plugins")
	if err != nil {
		t.Fatal(err)
	}
	dataDir := t.TempDir()
	vaultDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(vaultDir, "notes"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(vaultDir, "notes/plan.md"), []byte("# Quarterly Plan\nInitial draft content."), 0o600); err != nil {
		t.Fatal(err)
	}

	h, err := newHost(pluginsDir, dataDir, "", "Asia/Shanghai")
	if err != nil {
		t.Fatal(err)
	}
	defer h.close()

	snaps := h.dispatch(t.Context(), request{Method: "plugins.list"}).Result.([]pluginSnapshot)
	snapByID := map[string]pluginSnapshot{}
	for _, s := range snaps {
		snapByID[s.PluginID] = s
	}
	if !snapByID["todo"].Enabled || !snapByID["calendar"].Enabled || snapByID["obsidian"].Enabled {
		t.Fatalf("unexpected default enabled states: todo=%v calendar=%v obsidian=%v", snapByID["todo"].Enabled, snapByID["calendar"].Enabled, snapByID["obsidian"].Enabled)
	}

	todoCreateResp := h.dispatch(t.Context(), request{
		Method: "tools.invoke",
		Params: json.RawMessage(`{"name":"todo__create","input":{"title":"Submit report","due":"2030-05-01","reminderAt":"2030-05-01T09:00:00+08:00"},"context":{"threadId":"t-int"}}`),
	})
	if todoCreateResp.Error != nil {
		t.Fatal(todoCreateResp.Error)
	}
	var createdTodo struct {
		ID         string `json:"id"`
		ReminderAt string `json:"reminderAt"`
	}
	if err := json.Unmarshal(todoCreateResp.Result.(json.RawMessage), &createdTodo); err != nil {
		t.Fatal(err)
	}
	if createdTodo.ID == "" || createdTodo.ReminderAt == "" {
		t.Fatalf("expected todo reminderAt persisted: %+v", createdTodo)
	}

	schedBytes, err := os.ReadFile(filepath.Join(dataDir, "todo", "schedules.json"))
	if err != nil || !strings.Contains(string(schedBytes), createdTodo.ID) {
		t.Fatalf("expected schedule persisted for todo reminder, got %q (%v)", string(schedBytes), err)
	}

	todoCtxSearch := h.dispatch(t.Context(), request{
		Method: "context.search",
		Params: json.RawMessage(`{"pluginId":"todo","kind":"todo-item","query":"Submit"}`),
	})
	if todoCtxSearch.Error != nil {
		t.Fatal(todoCtxSearch.Error)
	}
	if items := todoCtxSearch.Result.([]contextSearchItem); len(items) != 1 || items[0].ID != createdTodo.ID {
		t.Fatalf("unexpected todo context search: %+v", items)
	}

	calCreateParams := `{"name":"calendar__create","input":{"title":"Design Sync","startAt":"2030-05-02T15:00:00+08:00","timeZone":"Asia/Shanghai"},"context":{"threadId":"t-cal","operationKey":"cal-op-1"}}`
	calResp := h.dispatch(t.Context(), request{Method: "tools.invoke", Params: json.RawMessage(calCreateParams)})
	if calResp.Error != nil {
		t.Fatal(calResp.Error)
	}
	var createdCal struct {
		ID                     string `json:"id"`
		CreatedAt              string `json:"createdAt"`
		DefaultDurationApplied bool   `json:"defaultDurationApplied"`
	}
	if err := json.Unmarshal(calResp.Result.(json.RawMessage), &createdCal); err != nil {
		t.Fatal(err)
	}
	if createdCal.ID == "" || !createdCal.DefaultDurationApplied {
		t.Fatalf("unexpected calendar create result: %+v", createdCal)
	}

	calUndoParams, _ := json.Marshal(map[string]any{
		"name":    "calendar__delete",
		"input":   map[string]string{"id": createdCal.ID, "undoCreatedAt": createdCal.CreatedAt},
		"context": map[string]string{"threadId": "t-cal"},
	})
	calUndoResp := h.dispatch(t.Context(), request{Method: "tools.invoke", Params: calUndoParams})
	if calUndoResp.Error != nil {
		t.Fatal(calUndoResp.Error)
	}
	var calDeleted struct {
		Deleted bool `json:"deleted"`
	}
	if err := json.Unmarshal(calUndoResp.Result.(json.RawMessage), &calDeleted); err != nil || !calDeleted.Deleted {
		t.Fatalf("expected calendar undo delete=true, got %s (%v)", string(calUndoResp.Result.(json.RawMessage)), err)
	}

	calReplayResp := h.dispatch(t.Context(), request{Method: "tools.invoke", Params: json.RawMessage(calCreateParams)})
	if calReplayResp.Error != nil {
		t.Fatal(calReplayResp.Error)
	}
	var calReplay struct {
		Undone bool `json:"undone"`
	}
	if err := json.Unmarshal(calReplayResp.Result.(json.RawMessage), &calReplay); err != nil || !calReplay.Undone {
		t.Fatalf("expected replayed calendar create to honor undo tombstone, got %s (%v)", string(calReplayResp.Result.(json.RawMessage)), err)
	}

	if resp := h.dispatch(t.Context(), request{
		Method: "tools.invoke",
		Params: json.RawMessage(`{"name":"obsidian__search","input":{"query":"Quarterly"},"context":{}}`),
	}); resp.Error == nil || resp.Error.Code != "plugin_not_enabled" {
		t.Fatalf("expected obsidian disabled by default, got %+v", resp)
	}

	if resp := h.dispatch(t.Context(), request{
		Method: "plugins.setEnabled",
		Params: json.RawMessage(`{"pluginId":"obsidian","enabled":true}`),
	}); resp.Error == nil || resp.Error.Code != "folder_not_selected" {
		t.Fatalf("expected folder_not_selected before vault selection, got %+v", resp)
	}

	setFolderParams, _ := json.Marshal(map[string]string{"pluginId": "obsidian", "folderPath": vaultDir})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.setFolder", Params: setFolderParams}); resp.Error != nil {
		t.Fatal(resp.Error)
	}
	if resp := h.dispatch(t.Context(), request{
		Method: "plugins.setEnabled",
		Params: json.RawMessage(`{"pluginId":"obsidian","enabled":true}`),
	}); resp.Error != nil {
		t.Fatal(resp.Error)
	}

	obsSearch := h.dispatch(t.Context(), request{
		Method: "tools.invoke",
		Params: json.RawMessage(`{"name":"obsidian__search","input":{"query":"Quarterly"},"context":{}}`),
	})
	if obsSearch.Error != nil {
		t.Fatal(obsSearch.Error)
	}
	var searchOut struct {
		Matches []struct {
			Path string `json:"path"`
		} `json:"matches"`
	}
	if err := json.Unmarshal(obsSearch.Result.(json.RawMessage), &searchOut); err != nil || len(searchOut.Matches) != 1 || searchOut.Matches[0].Path != "notes/plan.md" {
		t.Fatalf("unexpected obsidian search output: %s (%v)", string(obsSearch.Result.(json.RawMessage)), err)
	}

	obsRead := h.dispatch(t.Context(), request{
		Method: "tools.invoke",
		Params: json.RawMessage(`{"name":"obsidian__read","input":{"path":"notes/plan.md"},"context":{}}`),
	})
	if obsRead.Error != nil {
		t.Fatal(obsRead.Error)
	}
	var readOut struct {
		SHA256             string `json:"sha256"`
		UntrustedReference bool   `json:"untrustedReference"`
	}
	if err := json.Unmarshal(obsRead.Result.(json.RawMessage), &readOut); err != nil || readOut.SHA256 == "" || !readOut.UntrustedReference {
		t.Fatalf("unexpected obsidian read output: %s (%v)", string(obsRead.Result.(json.RawMessage)), err)
	}

	unapprovedWrite, _ := json.Marshal(map[string]any{
		"name":     "obsidian__write",
		"input":    map[string]string{"path": "notes/plan.md", "content": "hijack", "expectedSha256": readOut.SHA256},
		"context":  map[string]string{"threadId": "t-obs"},
		"approved": false,
	})
	if resp := h.dispatch(t.Context(), request{Method: "tools.invoke", Params: unapprovedWrite}); resp.Error == nil || resp.Error.Code != "capability_denied" {
		t.Fatalf("expected capability_denied for unapproved obsidian__write, got %+v", resp)
	}

	approvedWrite, _ := json.Marshal(map[string]any{
		"name":     "obsidian__write",
		"input":    map[string]string{"path": "notes/plan.md", "content": "# Quarterly Plan\nUpdated content.", "expectedSha256": readOut.SHA256},
		"context":  map[string]string{"threadId": "t-obs"},
		"approved": true,
	})
	obsWriteOK := h.dispatch(t.Context(), request{Method: "tools.invoke", Params: approvedWrite})
	if obsWriteOK.Error != nil {
		t.Fatal(obsWriteOK.Error)
	}
	var writeOK struct {
		Written bool   `json:"written"`
		SHA256  string `json:"sha256"`
	}
	if err := json.Unmarshal(obsWriteOK.Result.(json.RawMessage), &writeOK); err != nil || !writeOK.Written || writeOK.SHA256 == "" || writeOK.SHA256 == readOut.SHA256 {
		t.Fatalf("unexpected approved obsidian write output: %s (%v)", string(obsWriteOK.Result.(json.RawMessage)), err)
	}

	obsWriteConflict := h.dispatch(t.Context(), request{Method: "tools.invoke", Params: approvedWrite})
	if obsWriteConflict.Error != nil {
		t.Fatal(obsWriteConflict.Error)
	}
	var writeConflict struct {
		Written       bool   `json:"written"`
		Conflict      bool   `json:"conflict"`
		CurrentSHA256 string `json:"currentSha256"`
	}
	if err := json.Unmarshal(obsWriteConflict.Result.(json.RawMessage), &writeConflict); err != nil || writeConflict.Written || !writeConflict.Conflict || writeConflict.CurrentSHA256 != writeOK.SHA256 {
		t.Fatalf("expected conflict with current sha256, got %s (%v)", string(obsWriteConflict.Result.(json.RawMessage)), err)
	}

	readOnlyCheckOK := h.dispatch(t.Context(), request{
		Method: "tools.invoke",
		Params: json.RawMessage(`{"name":"obsidian__read","input":{"path":"notes/plan.md"},"context":{},"requireReadOnly":true}`),
	})
	if readOnlyCheckOK.Error != nil {
		t.Fatalf("expected readOnly tool to pass requireReadOnly, got %+v", readOnlyCheckOK.Error)
	}

	readOnlyWriteDenied, _ := json.Marshal(map[string]any{
		"name":            "obsidian__write",
		"input":           map[string]string{"path": "notes/plan.md", "content": "should not run", "expectedSha256": writeOK.SHA256},
		"context":         map[string]string{"threadId": "t-obs"},
		"approved":        true,
		"requireReadOnly": true,
	})
	if resp := h.dispatch(t.Context(), request{Method: "tools.invoke", Params: readOnlyWriteDenied}); resp.Error == nil || resp.Error.Code != "capability_denied" {
		t.Fatalf("expected capability_denied when requireReadOnly is set on writable tool, got %+v", resp)
	}
}

func TestDispatchToolInvokeRechecksReadOnlyUnderPluginOpLockAcrossReload(t *testing.T) {
	plugins, err := filepath.Abs("../plugins")
	if err != nil {
		t.Fatal(err)
	}
	h, err := newHost(plugins, t.TempDir(), "", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	defer h.close()

	srcDir := t.TempDir()
	manifestV1 := `{
		"id": "r9reload",
		"name": "R9 Reload Test",
		"version": "1.0.0",
		"api": 2,
		"kind": "functional",
		"description": "Round 9 reload race test",
		"icon": "book-open",
		"worker": "worker.js",
		"capabilities": ["agent.tools"],
		"contributes": {
			"tools": [
				{
					"name": "check",
					"title": "Check",
					"description": "Read-only v1",
					"readOnly": true,
					"inputSchema": {"type": "object", "properties": {}, "additionalProperties": false},
					"confirm": false
				}
			]
		}
	}`
	workerV1 := `export const tools = { check: () => ({ version: 1 }) };`
	if err := os.WriteFile(filepath.Join(srcDir, "plugin.json"), []byte(manifestV1), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(srcDir, "worker.js"), []byte(workerV1), 0o600); err != nil {
		t.Fatal(err)
	}

	installParams, _ := json.Marshal(map[string]any{"sourceDir": srcDir, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installParams}); resp.Error != nil {
		t.Fatalf("install failed: %+v", resp.Error)
	}

	roParams := json.RawMessage(`{"name":"r9reload__check","input":{},"context":{},"requireReadOnly":true}`)
	v1Resp := h.dispatch(t.Context(), request{Method: "tools.invoke", Params: roParams})
	if v1Resp.Error != nil {
		t.Fatalf("v1 readOnly invoke failed: %+v", v1Resp.Error)
	}

	manifestV2 := strings.Replace(manifestV1, `"version": "1.0.0"`, `"version": "2.0.0"`, 1)
	manifestV2 = strings.Replace(manifestV2, `"readOnly": true`, `"readOnly": false`, 1)
	workerV2 := `export const tools = { check: () => ({ version: 2, mutated: true }) };`
	if err := os.WriteFile(filepath.Join(srcDir, "plugin.json"), []byte(manifestV2), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(srcDir, "worker.js"), []byte(workerV2), 0o600); err != nil {
		t.Fatal(err)
	}
	workerFilesV2, err := collectWorkerFiles(os.DirFS(srcDir))
	if err != nil {
		t.Fatal(err)
	}

	h.mu.Lock()
	entry := h.findFunctionalLocked("r9reload")
	h.mu.Unlock()
	if entry == nil {
		t.Fatal("missing r9reload entry")
	}

	entry.opMu.Lock()
	invokeDone := make(chan response, 1)
	go func() {
		invokeDone <- h.dispatch(t.Context(), request{Method: "tools.invoke", Params: roParams})
	}()
	time.Sleep(15 * time.Millisecond)

	h.mu.Lock()
	entry.manifest.Version = "2.0.0"
	entry.manifest.Contributes.Tools[0].ReadOnly = false
	entry.load.Files = workerFilesV2
	if entry.worker != nil {
		w := entry.worker
		entry.worker = nil
		h.mu.Unlock()
		w.close()
		h.mu.Lock()
	}
	h.rebuildCatalogLocked()
	h.mu.Unlock()
	entry.opMu.Unlock()

	raceResp := <-invokeDone
	if raceResp.Error == nil || raceResp.Error.Code != "capability_denied" {
		t.Fatalf("expected capability_denied when tool flipped writable before opMu acquired, got %+v", raceResp)
	}

	reloadParams, _ := json.Marshal(map[string]any{"pluginId": "r9reload", "sourceDir": srcDir})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.reload", Params: reloadParams}); resp.Error != nil {
		t.Fatalf("reload failed: %+v", resp.Error)
	}
	postReloadResp := h.dispatch(t.Context(), request{Method: "tools.invoke", Params: roParams})
	if postReloadResp.Error == nil || postReloadResp.Error.Code != "capability_denied" {
		t.Fatalf("expected capability_denied after reload flipped readOnly to false, got %+v", postReloadResp)
	}
}

func TestRound10PluginDescriptorHashUninstallAndRegistryRollback(t *testing.T) {
	plugins, err := filepath.Abs("../plugins")
	if err != nil {
		t.Fatal(err)
	}
	dataDir := t.TempDir()
	h, err := newHost(plugins, dataDir, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	defer h.close()

	srcDir := t.TempDir()
	manifestV1 := `{
		"id": "r10plug",
		"name": "R10 Plugin",
		"version": "1.0.0",
		"api": 2,
		"kind": "functional",
		"description": "Round 10 descriptor hash and uninstall test",
		"icon": "book-open",
		"worker": "worker.js",
		"capabilities": ["agent.tools"],
		"contributes": {
			"tools": [
				{
					"name": "act",
					"title": "Act",
					"description": "Action v1",
					"readOnly": false,
					"confirm": true,
					"inputSchema": {"type": "object", "properties": {}, "additionalProperties": false}
				}
			]
		}
	}`
	workerV1 := `export const tools = { act: () => ({ v: 1 }) };`
	if err := os.WriteFile(filepath.Join(srcDir, "plugin.json"), []byte(manifestV1), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(srcDir, "worker.js"), []byte(workerV1), 0o600); err != nil {
		t.Fatal(err)
	}
	installParams, _ := json.Marshal(map[string]any{"sourceDir": srcDir, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installParams}); resp.Error != nil {
		t.Fatalf("install failed: %+v", resp.Error)
	}

	catalog := h.dispatch(t.Context(), request{Method: "tools.list"}).Result.([]toolDescriptor)
	var v1Hash string
	for _, item := range catalog {
		if item.Name == "r10plug__act" {
			v1Hash = item.DescriptorHash
		}
	}
	if v1Hash == "" {
		t.Fatal("expected non-empty descriptorHash for r10plug__act")
	}

	workerV2 := `export const tools = { act: () => ({ v: 2 }) };`
	if err := os.WriteFile(filepath.Join(srcDir, "worker.js"), []byte(workerV2), 0o600); err != nil {
		t.Fatal(err)
	}
	reloadParams, _ := json.Marshal(map[string]any{"pluginId": "r10plug", "sourceDir": srcDir})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.reload", Params: reloadParams}); resp.Error != nil {
		t.Fatalf("reload failed: %+v", resp.Error)
	}

	staleInvoke, _ := json.Marshal(map[string]any{
		"name":                   "r10plug__act",
		"input":                  map[string]any{},
		"context":                map[string]any{},
		"approved":               true,
		"expectedDescriptorHash": v1Hash,
	})
	staleResp := h.dispatch(t.Context(), request{Method: "tools.invoke", Params: staleInvoke})
	if staleResp.Error == nil || staleResp.Error.Code != "capabilities_changed" {
		t.Fatalf("expected capabilities_changed for stale descriptorHash after reload, got %+v", staleResp)
	}

	if err := os.Chmod(dataDir, 0o500); err != nil {
		t.Fatal(err)
	}
	disableParams, _ := json.Marshal(map[string]any{"pluginId": "r10plug", "enabled": false})
	failDisable := h.dispatch(t.Context(), request{Method: "plugins.setEnabled", Params: disableParams})
	if err := os.Chmod(dataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if failDisable.Error == nil {
		t.Fatalf("expected setEnabled(false) to fail when registry directory is read-only, got %+v", failDisable)
	}
	h.mu.Lock()
	entry := h.findFunctionalLocked("r10plug")
	stillEnabled := entry != nil && entry.enabled
	h.mu.Unlock()
	if !stillEnabled {
		t.Fatal("expected failed setEnabled(false) to roll back enabled state in memory")
	}

	uninstallParams, _ := json.Marshal(map[string]any{"pluginId": "r10plug", "deleteData": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.uninstall", Params: uninstallParams}); resp.Error != nil {
		t.Fatalf("uninstall failed: %+v", resp.Error)
	}
	if _, postUninstallErr := h.invokePlugin(t.Context(), entry, protocol.PluginInvokeRequest{
		Kind:  "tool",
		Name:  "act",
		Input: json.RawMessage(`{}`),
	}, false); postUninstallErr == nil || postUninstallErr.Code != "plugin_not_enabled" {
		t.Fatalf("expected plugin_not_enabled on detached uninstalled entry, got %+v", postUninstallErr)
	}
	if _, viewErr := h.invokePlugin(t.Context(), entry, protocol.PluginInvokeRequest{
		Kind:  "view",
		Name:  "main",
		Input: json.RawMessage(`{}`),
	}, false); viewErr == nil || viewErr.Code != "plugin_not_enabled" {
		t.Fatalf("expected plugin_not_enabled for view invoke on uninstalled entry, got %+v", viewErr)
	}
	entry.opMu.Lock()
	restarted := entry.worker != nil
	entry.opMu.Unlock()
	if restarted {
		t.Fatal("expected uninstalled plugin entry not to restart worker")
	}
}

func TestRound11PluginReloadRollbackEntryHashAndFolderCaps(t *testing.T) {
	pluginsDir, err := filepath.Abs("../plugins")
	if err != nil {
		t.Fatal(err)
	}
	dataDir := t.TempDir()
	h, err := newHost(pluginsDir, dataDir, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	defer h.close()

	funcSrc := t.TempDir()
	funcManifestV1 := `{
		"api": 2,
		"id": "r11func",
		"name": "R11 Func",
		"version": "1.0.0",
		"kind": "functional",
		"description": "Round 11 functional test plugin",
		"icon": "book-open",
		"worker": "a.js",
		"capabilities": ["agent.tools", "fs.folder"],
		"contributes": {
			"tools": [
				{
					"name": "act",
					"title": "Act",
					"description": "Act",
					"readOnly": false,
					"confirm": true,
					"inputSchema": {"type": "object", "properties": {}, "additionalProperties": false}
				}
			]
		}
	}`
	workerA := `export const tools = { act: async () => ({ from: "a", files: await xtwork.folder.list("") }) };`
	workerB := `export const tools = { act: async () => ({ from: "b" }) };`
	if err := os.WriteFile(filepath.Join(funcSrc, "plugin.json"), []byte(funcManifestV1), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(funcSrc, "a.js"), []byte(workerA), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(funcSrc, "b.js"), []byte(workerB), 0o600); err != nil {
		t.Fatal(err)
	}
	boundFolder := t.TempDir()
	if err := os.WriteFile(filepath.Join(boundFolder, "hello.txt"), []byte("hi"), 0o600); err != nil {
		t.Fatal(err)
	}
	installFuncParams, _ := json.Marshal(map[string]any{"sourceDir": funcSrc, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installFuncParams}); resp.Error != nil {
		t.Fatalf("install func failed: %+v", resp.Error)
	}
	setFolderParams, _ := json.Marshal(map[string]any{"pluginId": "r11func", "folderPath": boundFolder})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.setFolder", Params: setFolderParams}); resp.Error != nil {
		t.Fatalf("setFolder failed: %+v", resp.Error)
	}
	enableFuncParams, _ := json.Marshal(map[string]any{"pluginId": "r11func", "enabled": true, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.setEnabled", Params: enableFuncParams}); resp.Error != nil {
		t.Fatalf("enable func failed: %+v", resp.Error)
	}

	invokeV1Params, _ := json.Marshal(map[string]any{
		"name":     "r11func__act",
		"input":    map[string]any{},
		"context":  map[string]any{},
		"approved": true,
	})
	invokeV1Resp := h.dispatch(t.Context(), request{Method: "tools.invoke", Params: invokeV1Params})
	if invokeV1Resp.Error != nil {
		t.Fatalf("initial invoke failed: %+v", invokeV1Resp.Error)
	}

	if err := os.Chmod(dataDir, 0o500); err != nil {
		t.Fatal(err)
	}
	clearFolderParams, _ := json.Marshal(map[string]any{"pluginId": "r11func", "folderPath": ""})
	clearFail := h.dispatch(t.Context(), request{Method: "plugins.setFolder", Params: clearFolderParams})
	if err := os.Chmod(dataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if clearFail.Error == nil {
		t.Fatalf("expected setFolder clear to fail on read-only dataDir, got %+v", clearFail)
	}
	h.mu.Lock()
	funcEntry := h.findFunctionalLocked("r11func")
	hasLoadFolderCap := funcEntry != nil && slices.Contains(funcEntry.load.Capabilities, "fs.folder")
	h.mu.Unlock()
	if !hasLoadFolderCap {
		t.Fatal("expected failed setFolder rollback to restore p.load.Capabilities including fs.folder")
	}
	postFolderRollbackInvoke := h.dispatch(t.Context(), request{Method: "tools.invoke", Params: invokeV1Params})
	if postFolderRollbackInvoke.Error != nil {
		t.Fatalf("expected worker fs.folder call to succeed after failed setFolder rollback, got %+v", postFolderRollbackInvoke.Error)
	}

	workerAV2 := `export const tools = { act: async () => ({ from: "a-v2" }) };`
	if err := os.WriteFile(filepath.Join(funcSrc, "a.js"), []byte(workerAV2), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dataDir, 0o500); err != nil {
		t.Fatal(err)
	}
	reloadFuncParams, _ := json.Marshal(map[string]any{"pluginId": "r11func", "sourceDir": funcSrc})
	reloadFuncFail := h.dispatch(t.Context(), request{Method: "plugins.reload", Params: reloadFuncParams})
	if err := os.Chmod(dataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if reloadFuncFail.Error == nil {
		t.Fatalf("expected functional reload to fail on read-only dataDir, got %+v", reloadFuncFail)
	}
	installedWorkerBytes, err := os.ReadFile(filepath.Join(h.installedDir, "r11func", "a.js"))
	if err != nil {
		t.Fatal(err)
	}
	if string(installedWorkerBytes) != workerA {
		t.Fatalf("expected failed functional reload to restore installed a.js, got %q", string(installedWorkerBytes))
	}
	h.mu.Lock()
	revAfterFailedReload := funcEntry.revision
	h.mu.Unlock()
	if revAfterFailedReload != 1 {
		t.Fatalf("expected revision to stay 1 after failed reload, got %d", revAfterFailedReload)
	}

	if err := os.WriteFile(filepath.Join(funcSrc, "a.js"), []byte(workerA), 0o600); err != nil {
		t.Fatal(err)
	}
	catalogBeforeEntrySwap := h.dispatch(t.Context(), request{Method: "tools.list"}).Result.([]toolDescriptor)
	var hashEntryA string
	for _, item := range catalogBeforeEntrySwap {
		if item.Name == "r11func__act" {
			hashEntryA = item.DescriptorHash
		}
	}
	if hashEntryA == "" {
		t.Fatal("expected non-empty descriptorHash for entry a.js")
	}

	uninstallFuncParams, _ := json.Marshal(map[string]any{"pluginId": "r11func", "deleteData": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.uninstall", Params: uninstallFuncParams}); resp.Error != nil {
		t.Fatalf("uninstall func failed: %+v", resp.Error)
	}
	funcManifestEntryB := strings.Replace(funcManifestV1, `"worker": "a.js"`, `"worker": "b.js"`, 1)
	if err := os.WriteFile(filepath.Join(funcSrc, "plugin.json"), []byte(funcManifestEntryB), 0o600); err != nil {
		t.Fatal(err)
	}
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installFuncParams}); resp.Error != nil {
		t.Fatalf("reinstall func with worker b.js failed: %+v", resp.Error)
	}
	if resp := h.dispatch(t.Context(), request{Method: "plugins.setFolder", Params: setFolderParams}); resp.Error != nil {
		t.Fatalf("re-setFolder failed: %+v", resp.Error)
	}
	if resp := h.dispatch(t.Context(), request{Method: "plugins.setEnabled", Params: enableFuncParams}); resp.Error != nil {
		t.Fatalf("re-enable func failed: %+v", resp.Error)
	}
	staleEntryInvoke, _ := json.Marshal(map[string]any{
		"name":                   "r11func__act",
		"input":                  map[string]any{},
		"context":                map[string]any{},
		"approved":               true,
		"expectedDescriptorHash": hashEntryA,
	})
	staleEntryResp := h.dispatch(t.Context(), request{Method: "tools.invoke", Params: staleEntryInvoke})
	if staleEntryResp.Error == nil || staleEntryResp.Error.Code != "capabilities_changed" {
		t.Fatalf("expected capabilities_changed when manifest worker changed from a.js to b.js, got %+v", staleEntryResp)
	}

	appSrc := t.TempDir()
	appManifestV1 := `{
		"api": 2,
		"id": "r11app",
		"name": "R11 App V1",
		"version": "1.0.0",
		"kind": "appearance",
		"description": "Round 11 appearance test plugin",
		"icon": "palette",
		"contributes": {
			"theme": {
				"id": "r11-theme",
				"tokens": { "background": "#101010", "foreground": "#f7f7f7" }
			}
		}
	}`
	if err := os.WriteFile(filepath.Join(appSrc, "plugin.json"), []byte(appManifestV1), 0o600); err != nil {
		t.Fatal(err)
	}
	installAppParams, _ := json.Marshal(map[string]any{"sourceDir": appSrc})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installAppParams}); resp.Error != nil {
		t.Fatalf("install appearance failed: %+v", resp.Error)
	}
	appManifestV2 := strings.Replace(appManifestV1, "R11 App V1", "R11 App V2", 1)
	if err := os.WriteFile(filepath.Join(appSrc, "plugin.json"), []byte(appManifestV2), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dataDir, 0o500); err != nil {
		t.Fatal(err)
	}
	reloadAppParams, _ := json.Marshal(map[string]any{"pluginId": "r11app", "sourceDir": appSrc})
	reloadAppFail := h.dispatch(t.Context(), request{Method: "plugins.reload", Params: reloadAppParams})
	if err := os.Chmod(dataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if reloadAppFail.Error == nil {
		t.Fatalf("expected appearance reload to fail on read-only dataDir, got %+v", reloadAppFail)
	}
	installedAppManifest, err := os.ReadFile(filepath.Join(h.installedDir, "r11app", "plugin.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(installedAppManifest), "R11 App V1") {
		t.Fatalf("expected failed appearance reload to restore installed plugin.json, got %q", string(installedAppManifest))
	}
}

func TestRound12AppearanceReloadUninstallSerializationAndViewAssetIsolation(t *testing.T) {
	pluginsDir := t.TempDir()
	dataDir := t.TempDir()
	t.Cleanup(func() {
		_ = os.Chmod(dataDir, 0o700)
	})
	h, err := newHost(pluginsDir, dataDir, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	defer h.close()

	appSrcV1 := t.TempDir()
	appSrcV2 := t.TempDir()
	appSrcV3 := t.TempDir()
	appManifestTemplate := `{
		"api": 2,
		"id": "r12app",
		"name": "%s",
		"version": "1.0.0",
		"kind": "appearance",
		"description": "Round 12 appearance plugin",
		"icon": "palette",
		"contributes": {
			"theme": {
				"id": "r12-theme",
				"tokens": { "background": "#111111", "foreground": "#eeeeee" }
			}
		}
	}`
	if err := os.WriteFile(filepath.Join(appSrcV1, "plugin.json"), []byte(fmt.Sprintf(appManifestTemplate, "R12 App V1")), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(appSrcV2, "plugin.json"), []byte(fmt.Sprintf(appManifestTemplate, "R12 App V2")), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(appSrcV3, "plugin.json"), []byte(fmt.Sprintf(appManifestTemplate, "R12 App V3")), 0o600); err != nil {
		t.Fatal(err)
	}

	installAppParams, _ := json.Marshal(map[string]any{"sourceDir": appSrcV1})
	reloadAppV2Params, _ := json.Marshal(map[string]any{"pluginId": "r12app", "sourceDir": appSrcV2})
	reloadAppV3Params, _ := json.Marshal(map[string]any{"pluginId": "r12app", "sourceDir": appSrcV3})
	uninstallAppParams, _ := json.Marshal(map[string]any{"pluginId": "r12app", "deleteData": true})

	for range 8 {
		if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installAppParams}); resp.Error != nil {
			t.Fatalf("install r12app failed: %+v", resp.Error)
		}
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			_ = h.dispatch(t.Context(), request{Method: "plugins.reload", Params: reloadAppV2Params})
		}()
		go func() {
			defer wg.Done()
			resp := h.dispatch(t.Context(), request{Method: "plugins.uninstall", Params: uninstallAppParams})
			if resp.Error != nil {
				t.Errorf("uninstall r12app failed: %+v", resp.Error)
			}
		}()
		wg.Wait()

		h.mu.Lock()
		stillPresent := h.findAppearanceLocked("r12app") != nil
		h.mu.Unlock()
		if stillPresent {
			t.Fatal("expected r12app to be absent from host appearances after uninstall")
		}
		if _, statErr := os.Lstat(filepath.Join(h.installedDir, "r12app")); !os.IsNotExist(statErr) {
			t.Fatalf("expected installed r12app directory to stay deleted after concurrent reload+uninstall, statErr=%v", statErr)
		}
	}

	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installAppParams}); resp.Error != nil {
		t.Fatalf("reinstall r12app failed: %+v", resp.Error)
	}
	if err := os.Chmod(dataDir, 0o500); err != nil {
		t.Fatal(err)
	}
	var reloadWG sync.WaitGroup
	reloadWG.Add(2)
	var reloadErr1, reloadErr2 *protocol.Error
	go func() {
		defer reloadWG.Done()
		reloadErr1 = h.dispatch(t.Context(), request{Method: "plugins.reload", Params: reloadAppV2Params}).Error
	}()
	go func() {
		defer reloadWG.Done()
		reloadErr2 = h.dispatch(t.Context(), request{Method: "plugins.reload", Params: reloadAppV3Params}).Error
	}()
	reloadWG.Wait()
	if err := os.Chmod(dataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if reloadErr1 == nil || reloadErr2 == nil {
		t.Fatalf("expected both overlapping appearance reloads to fail on read-only dataDir, got err1=%+v err2=%+v", reloadErr1, reloadErr2)
	}
	appManifestOnDisk, err := os.ReadFile(filepath.Join(h.installedDir, "r12app", "plugin.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(appManifestOnDisk), "R12 App V1") {
		t.Fatalf("expected overlapping failed appearance reloads to preserve V1 on disk, got %q", string(appManifestOnDisk))
	}

	viewSrcV1 := t.TempDir()
	viewSrcV2 := t.TempDir()
	viewManifest := `{
		"api": 2,
		"id": "r12view",
		"name": "R12 View Plugin",
		"version": "1.0.0",
		"kind": "functional",
		"description": "Round 12 view asset isolation test plugin",
		"icon": "puzzle",
		"worker": "worker.js",
		"capabilities": [],
		"contributes": {
			"views": [
				{
					"id": "main",
					"title": "Main",
					"placement": "panel",
					"entry": "ui/index.html"
				}
			]
		}
	}`
	for _, pair := range []struct {
		dir  string
		html string
	}{
		{dir: viewSrcV1, html: "<h1>V1</h1>"},
		{dir: viewSrcV2, html: "<h1>V2</h1>"},
	} {
		if err := os.MkdirAll(filepath.Join(pair.dir, "ui"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(pair.dir, "plugin.json"), []byte(viewManifest), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(pair.dir, "worker.js"), []byte(`export const tools = {};`), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(pair.dir, "ui", "index.html"), []byte(pair.html), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	installViewParams, _ := json.Marshal(map[string]any{"sourceDir": viewSrcV1})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installViewParams}); resp.Error != nil {
		t.Fatalf("install r12view failed: %+v", resp.Error)
	}

	assetParams, _ := json.Marshal(map[string]any{"pluginId": "r12view", "viewId": "main"})
	readViewAsset := func() (string, *protocol.Error) {
		resp := h.dispatch(t.Context(), request{Method: "views.asset", Params: assetParams})
		if resp.Error != nil {
			return "", resp.Error
		}
		bodyB64 := resp.Result.(map[string]any)["bodyBase64"].(string)
		decoded, decErr := base64.StdEncoding.DecodeString(bodyB64)
		if decErr != nil {
			t.Fatalf("decode asset base64: %v", decErr)
		}
		return string(decoded), nil
	}

	initialHTML, initialErr := readViewAsset()
	if initialErr != nil || initialHTML != "<h1>V1</h1>" {
		t.Fatalf("expected initial views.asset V1, got html=%q err=%+v", initialHTML, initialErr)
	}

	h.mu.Lock()
	viewEntry := h.findFunctionalLocked("r12view")
	h.mu.Unlock()
	if viewEntry == nil {
		t.Fatal("expected r12view functional entry")
	}
	viewEntry.opMu.Lock()
	htmlWhileOpBusy, busyErr := readViewAsset()
	viewEntry.opMu.Unlock()
	if busyErr != nil || htmlWhileOpBusy != "<h1>V1</h1>" {
		t.Fatalf("expected views.asset not to wait behind p.opMu worker lock, got html=%q err=%+v", htmlWhileOpBusy, busyErr)
	}

	viewEntry.assetMu.Lock()
	assetDone := make(chan string, 1)
	go func() {
		html, perr := readViewAsset()
		if perr != nil {
			t.Errorf("blocked views.asset returned error: %+v", perr)
		}
		assetDone <- html
	}()
	select {
	case got := <-assetDone:
		viewEntry.assetMu.Unlock()
		t.Fatalf("expected views.asset to block while p.assetMu write lock is held, got %q immediately", got)
	case <-time.After(25 * time.Millisecond):
	}
	viewEntry.assetMu.Unlock()
	if got := <-assetDone; got != "<h1>V1</h1>" {
		t.Fatalf("expected unblocked views.asset to return V1, got %q", got)
	}

	reloadViewV2Params, _ := json.Marshal(map[string]any{"pluginId": "r12view", "sourceDir": viewSrcV2})
	if err := os.Chmod(dataDir, 0o500); err != nil {
		t.Fatal(err)
	}
	stopReaders := make(chan struct{})
	var readerWG sync.WaitGroup
	readerWG.Add(1)
	go func() {
		defer readerWG.Done()
		for {
			select {
			case <-stopReaders:
				return
			default:
				html, perr := readViewAsset()
				if perr != nil {
					t.Errorf("concurrent views.asset failed during rolled-back reload: %+v", perr)
					return
				}
				if html != "<h1>V1</h1>" {
					t.Errorf("concurrent views.asset observed uncommitted reload asset %q", html)
					return
				}
			}
		}
	}()
	for range 10 {
		resp := h.dispatch(t.Context(), request{Method: "plugins.reload", Params: reloadViewV2Params})
		if resp.Error == nil {
			t.Error("expected functional view reload to fail on read-only dataDir")
		}
	}
	close(stopReaders)
	readerWG.Wait()
	if err := os.Chmod(dataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	afterHTML, afterErr := readViewAsset()
	if afterErr != nil || afterHTML != "<h1>V1</h1>" {
		t.Fatalf("expected views.asset after rolled-back reloads to remain V1, got html=%q err=%+v", afterHTML, afterErr)
	}
}

func TestRound13PluginHostReservedIDUninstallFailureSnapshotOrderAndScheduleGuard(t *testing.T) {
	pluginsDir := t.TempDir()
	dataDir := t.TempDir()
	t.Cleanup(func() {
		_ = os.Chmod(filepath.Join(dataDir, "installed"), 0o700)
		_ = os.Chmod(dataDir, 0o700)
	})

	var snapMu sync.Mutex
	var emittedSnapshots [][]pluginSnapshot
	h, err := newHostWithOptions(pluginsDir, dataDir, "", "UTC", hostOptions{
		onEvent: func(event string, payload any) {
			if event != "server.snapshotChanged" {
				return
			}
			m, ok := payload.(map[string]any)
			if !ok {
				return
			}
			list, ok := m["plugins"].([]pluginSnapshot)
			if !ok {
				return
			}
			snapMu.Lock()
			emittedSnapshots = append(emittedSnapshots, slices.Clone(list))
			snapMu.Unlock()
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer h.close()

	reservedFuncSrc := t.TempDir()
	if err := os.WriteFile(filepath.Join(reservedFuncSrc, "plugin.json"), []byte(`{
		"api": 2,
		"id": "installed",
		"name": "Reserved Func",
		"version": "1.0.0",
		"kind": "functional",
		"description": "Reserved id test",
		"icon": "puzzle",
		"worker": "worker.js",
		"capabilities": []
	}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(reservedFuncSrc, "worker.js"), []byte(`export const tools = {};`), 0o600); err != nil {
		t.Fatal(err)
	}
	reservedFuncInstall, _ := json.Marshal(map[string]any{"sourceDir": reservedFuncSrc})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: reservedFuncInstall}); resp.Error == nil {
		t.Fatal("expected installing functional plugin with reserved id 'installed' to fail")
	}

	reservedAppSrc := t.TempDir()
	if err := os.WriteFile(filepath.Join(reservedAppSrc, "plugin.json"), []byte(`{
		"api": 2,
		"id": "installed",
		"name": "Reserved App",
		"version": "1.0.0",
		"kind": "appearance",
		"description": "Reserved app id test",
		"icon": "palette",
		"contributes": {
			"theme": { "id": "res-theme", "tokens": { "background": "#000000" } }
		}
	}`), 0o600); err != nil {
		t.Fatal(err)
	}
	reservedAppInstall, _ := json.Marshal(map[string]any{"sourceDir": reservedAppSrc})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: reservedAppInstall}); resp.Error == nil {
		t.Fatal("expected installing appearance plugin with reserved id 'installed' to fail")
	}

	schedSrc := t.TempDir()
	if err := os.WriteFile(filepath.Join(schedSrc, "plugin.json"), []byte(`{
		"api": 2,
		"id": "r13sched",
		"name": "R13 Sched",
		"version": "1.0.0",
		"kind": "functional",
		"description": "Round 13 schedule and uninstall test",
		"icon": "puzzle",
		"worker": "worker.js",
		"capabilities": ["schedule", "agent.tools"],
		"contributes": {
			"tools": [
				{
					"name": "ping",
					"title": "Ping",
					"description": "Ping tool.",
					"inputSchema": { "type": "object", "properties": {}, "additionalProperties": false },
					"readOnly": true,
					"confirm": false
				}
			]
		}
	}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(schedSrc, "worker.js"), []byte(`export const tools = { ping: async () => ({ ok: true }) }; export const onSchedule = async () => ({});`), 0o600); err != nil {
		t.Fatal(err)
	}
	installSchedParams, _ := json.Marshal(map[string]any{"sourceDir": schedSrc, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installSchedParams}); resp.Error != nil {
		t.Fatalf("install r13sched failed: %+v", resp.Error)
	}

	if err := os.Chmod(h.installedDir, 0o500); err != nil {
		t.Fatal(err)
	}
	uninstallSchedParams, _ := json.Marshal(map[string]any{"pluginId": "r13sched", "deleteData": true})
	uninstallFail := h.dispatch(t.Context(), request{Method: "plugins.uninstall", Params: uninstallSchedParams})
	if err := os.Chmod(h.installedDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if uninstallFail.Error == nil {
		t.Fatal("expected uninstall to fail when installedDir is read-only and files cannot be removed")
	}
	h.mu.Lock()
	schedEntry := h.findFunctionalLocked("r13sched")
	h.mu.Unlock()
	if schedEntry == nil || schedEntry.uninstalled {
		t.Fatal("expected failed uninstall to keep r13sched registered in host")
	}

	invokePingParams, _ := json.Marshal(map[string]any{
		"name":     "r13sched__ping",
		"input":    map[string]any{},
		"context":  map[string]any{},
		"approved": true,
	})
	if resp := h.dispatch(t.Context(), request{Method: "tools.invoke", Params: invokePingParams}); resp.Error != nil {
		t.Fatalf("ping r13sched failed: %+v", resp.Error)
	}

	pastDue := h.now().Add(-time.Minute).UTC().Format(time.RFC3339)
	schedEntry.schedule.mu.Lock()
	schedEntry.schedule.items["r13-job"] = scheduleEntry{
		ID:      "r13-job",
		At:      pastDue,
		Repeat:  "daily",
		Payload: json.RawMessage(`{"tick":1}`),
	}
	schedEntry.schedule.loaded = true
	seedErr := schedEntry.schedule.persistLocked(schedEntry.schedule.items)
	schedEntry.schedule.mu.Unlock()
	if seedErr != nil {
		t.Fatalf("seed schedule job failed: %v", seedErr)
	}

	schedEntry.opMu.Lock()
	var tickWG sync.WaitGroup
	tickWG.Add(1)
	go func() {
		defer tickWG.Done()
		h.runSchedules(t.Context())
	}()
	time.Sleep(20 * time.Millisecond)
	var uninstallResp response
	var uninstWG sync.WaitGroup
	uninstWG.Add(1)
	go func() {
		defer uninstWG.Done()
		uninstallResp = h.dispatch(t.Context(), request{Method: "plugins.uninstall", Params: uninstallSchedParams})
	}()
	time.Sleep(20 * time.Millisecond)
	schedEntry.opMu.Unlock()
	uninstWG.Wait()
	tickWG.Wait()
	if uninstallResp.Error != nil {
		t.Fatalf("expected r13sched uninstall to succeed, got %+v", uninstallResp.Error)
	}
	if _, statErr := os.Lstat(filepath.Join(h.dataDir, "r13sched", "schedules.json")); !os.IsNotExist(statErr) {
		t.Fatalf("expected schedules.json not to be recreated after uninstall with deleteData, statErr=%v", statErr)
	}

	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installSchedParams}); resp.Error != nil {
		t.Fatalf("reinstall r13sched failed: %+v", resp.Error)
	}
	if resp := h.dispatch(t.Context(), request{Method: "tools.invoke", Params: invokePingParams}); resp.Error != nil {
		t.Fatalf("reinstalled ping failed: %+v", resp.Error)
	}

	var reinstallWG sync.WaitGroup
	reinstallWG.Add(2)
	go func() {
		defer reinstallWG.Done()
		_ = h.dispatch(t.Context(), request{Method: "plugins.uninstall", Params: uninstallSchedParams})
	}()
	go func() {
		defer reinstallWG.Done()
		time.Sleep(5 * time.Millisecond)
		for range 20 {
			resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installSchedParams})
			if resp.Error == nil {
				return
			}
			time.Sleep(5 * time.Millisecond)
		}
	}()
	reinstallWG.Wait()

	h.mu.Lock()
	presentNow := h.findFunctionalLocked("r13sched") != nil
	h.mu.Unlock()
	snapMu.Lock()
	var lastEmitted []pluginSnapshot
	if len(emittedSnapshots) > 0 {
		lastEmitted = emittedSnapshots[len(emittedSnapshots)-1]
	}
	snapMu.Unlock()
	lastHasSched := false
	for _, s := range lastEmitted {
		if s.PluginID == "r13sched" {
			lastHasSched = true
			break
		}
	}
	if presentNow != lastHasSched {
		t.Fatalf("expected final emitted snapshot presence (%v) to match live host state (%v)", lastHasSched, presentNow)
	}

	reloadSchedParams, _ := json.Marshal(map[string]any{"pluginId": "r13sched", "sourceDir": schedSrc})
	var raceWG sync.WaitGroup
	raceWG.Add(2)
	go func() {
		defer raceWG.Done()
		_ = h.dispatch(t.Context(), request{Method: "plugins.install", Params: installSchedParams})
	}()
	go func() {
		defer raceWG.Done()
		_ = h.dispatch(t.Context(), request{Method: "plugins.reload", Params: reloadSchedParams})
	}()
	raceWG.Wait()

	h.mu.Lock()
	dupCount := 0
	for _, entry := range h.plugins {
		if entry.manifest.ID == "r13sched" {
			dupCount++
		}
	}
	h.mu.Unlock()
	if dupCount > 1 {
		t.Fatalf("expected no duplicate r13sched entries after concurrent install+reload, got %d", dupCount)
	}
}

func TestRound14UninstallCrashRecoveryDeleteDataBusyScheduleAndLegacyCache(t *testing.T) {
	pluginsDir := t.TempDir()
	dataDir := t.TempDir()
	t.Cleanup(func() {
		_ = os.Chmod(filepath.Join(dataDir, "installed"), 0o700)
		_ = os.Chmod(dataDir, 0o700)
	})

	h, err := newHost(pluginsDir, dataDir, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}

	makeSchedPluginSrc := func(id string) string {
		dir := t.TempDir()
		manifest := fmt.Sprintf(`{
			"api": 2,
			"id": %q,
			"name": %q,
			"version": "1.0.0",
			"kind": "functional",
			"description": "Round 14 test plugin",
			"icon": "puzzle",
			"worker": "worker.js",
			"capabilities": ["schedule", "storage"],
			"contributes": {}
		}`, id, "Plugin "+id)
		if err := os.WriteFile(filepath.Join(dir, "plugin.json"), []byte(manifest), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "worker.js"), []byte(`export const tools = {}; export const onSchedule = async () => ({ ok: true });`), 0o600); err != nil {
			t.Fatal(err)
		}
		return dir
	}

	crashSrc := makeSchedPluginSrc("r14crash")
	installCrashParams, _ := json.Marshal(map[string]any{"sourceDir": crashSrc, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installCrashParams}); resp.Error != nil {
		t.Fatalf("install r14crash failed: %+v", resp.Error)
	}
	crashDataFile := filepath.Join(dataDir, "r14crash", "storage.json")
	if err := os.MkdirAll(filepath.Dir(crashDataFile), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(crashDataFile, []byte(`{"keep":true}`), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := os.Chmod(dataDir, 0o500); err != nil {
		t.Fatal(err)
	}
	uninstallCrashParams, _ := json.Marshal(map[string]any{"pluginId": "r14crash", "deleteData": true})
	deleteDataFail := h.dispatch(t.Context(), request{Method: "plugins.uninstall", Params: uninstallCrashParams})
	if err := os.Chmod(dataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if deleteDataFail.Error == nil {
		t.Fatal("expected uninstall with deleteData=true to fail when dataDir is read-only")
	}
	h.mu.Lock()
	stillRegistered := h.findFunctionalLocked("r14crash") != nil
	h.mu.Unlock()
	if !stillRegistered {
		t.Fatal("expected r14crash to remain registered when dataDir removal fails")
	}
	if _, err := os.Stat(filepath.Join(h.installedDir, "r14crash", "plugin.json")); err != nil {
		t.Fatalf("expected installed r14crash to be rolled back intact, err=%v", err)
	}
	if _, err := os.Stat(crashDataFile); err != nil {
		t.Fatalf("expected r14crash data file to remain intact after failed uninstall, err=%v", err)
	}

	rollbackTestDir := t.TempDir()
	rbTarget := filepath.Join(rollbackTestDir, "rbplug")
	if err := os.MkdirAll(rbTarget, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(rbTarget, "marker.txt"), []byte("only-copy"), 0o600); err != nil {
		t.Fatal(err)
	}
	rbRem, err := beginDirectoryRemove(rbTarget, rollbackTestDir, "rbplug")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(rbTarget, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(rbTarget, "blocker.txt"), []byte("block"), 0o600); err != nil {
		t.Fatal(err)
	}
	if rbErr := rbRem.rollback(); rbErr == nil {
		t.Fatal("expected rollback into non-empty target to return error")
	}
	if _, statErr := os.Stat(filepath.Join(rbRem.backupDir, "marker.txt")); statErr != nil {
		t.Fatalf("expected failed rollback to preserve backup copy instead of deleting it, err=%v", statErr)
	}

	r14InstallRem, err := beginDirectoryRemove(filepath.Join(h.installedDir, "r14crash"), h.installedDir, "r14crash")
	if err != nil {
		t.Fatal(err)
	}
	r14DataRem, err := beginDirectoryRemove(filepath.Join(dataDir, "r14crash"), dataDir, "r14crash")
	if err != nil {
		t.Fatal(err)
	}
	if err := writeLifecycleTx(dataDir, lifecycleTx{
		OpID:          newOpID(),
		Kind:          "uninstall",
		PluginID:      "r14crash",
		TargetDir:     r14InstallRem.targetDir,
		BackupDir:     r14InstallRem.backupDir,
		BackupTrash:   r14InstallRem.trashParent,
		DataDir:       r14DataRem.targetDir,
		DataBackupDir: r14DataRem.backupDir,
		DataTrash:     r14DataRem.trashParent,
	}); err != nil {
		t.Fatal(err)
	}

	legacyCacheDir := filepath.Join(h.installedDir, "cache")
	if err := os.MkdirAll(legacyCacheDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(legacyCacheDir, "plugin.json"), []byte(`{
		"api": 2,
		"id": "cache",
		"name": "Legacy Cache Plugin",
		"version": "1.0.0",
		"kind": "functional",
		"description": "Pre-upgrade plugin named cache",
		"icon": "puzzle",
		"worker": "worker.js",
		"capabilities": [],
		"contributes": {}
	}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(legacyCacheDir, "worker.js"), []byte(`export const tools = {};`), 0o600); err != nil {
		t.Fatal(err)
	}
	h.close()

	reopened, err := newHost(pluginsDir, dataDir, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.close()

	reopened.mu.Lock()
	restoredCrash := reopened.findFunctionalLocked("r14crash") != nil
	loadedLegacyCache := reopened.findFunctionalLocked("cache") != nil
	reopened.mu.Unlock()
	if !restoredCrash {
		t.Fatal("expected interrupted uninstall backup to be restored on restart when registry still lists r14crash")
	}
	if _, err := os.Stat(crashDataFile); err != nil {
		t.Fatalf("expected interrupted uninstall data backup to be restored on restart, err=%v", err)
	}
	if !loadedLegacyCache {
		t.Fatal("expected pre-existing local plugin named 'cache' to remain visible after upgrade")
	}
	uninstallCacheParams, _ := json.Marshal(map[string]any{"pluginId": "cache", "deleteData": true})
	if resp := reopened.dispatch(t.Context(), request{Method: "plugins.uninstall", Params: uninstallCacheParams}); resp.Error != nil {
		t.Fatalf("expected pre-existing 'cache' plugin to be uninstallable, got %+v", resp.Error)
	}

	busySrc := makeSchedPluginSrc("r14busy")
	freeSrc := makeSchedPluginSrc("r14free")
	installBusy, _ := json.Marshal(map[string]any{"sourceDir": busySrc, "approveCapabilities": true})
	installFree, _ := json.Marshal(map[string]any{"sourceDir": freeSrc, "approveCapabilities": true})
	if resp := reopened.dispatch(t.Context(), request{Method: "plugins.install", Params: installBusy}); resp.Error != nil {
		t.Fatalf("install r14busy failed: %+v", resp.Error)
	}
	if resp := reopened.dispatch(t.Context(), request{Method: "plugins.install", Params: installFree}); resp.Error != nil {
		t.Fatalf("install r14free failed: %+v", resp.Error)
	}

	reopened.mu.Lock()
	busyEntry := reopened.findFunctionalLocked("r14busy")
	freeEntry := reopened.findFunctionalLocked("r14free")
	reopened.mu.Unlock()
	pastDue := reopened.now().Add(-time.Minute).UTC().Format(time.RFC3339)
	freeEntry.schedule.mu.Lock()
	freeEntry.schedule.items["free-job"] = scheduleEntry{
		ID:      "free-job",
		At:      pastDue,
		Repeat:  "daily",
		Payload: json.RawMessage(`{"ok":true}`),
	}
	freeEntry.schedule.loaded = true
	_ = freeEntry.schedule.persistLocked(freeEntry.schedule.items)
	freeEntry.schedule.mu.Unlock()

	busyEntry.opMu.Lock()
	done := make(chan struct{})
	go func() {
		reopened.runSchedules(t.Context())
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		busyEntry.opMu.Unlock()
		t.Fatal("expected runSchedules not to block behind busy plugin's opMu")
	}
	busyEntry.opMu.Unlock()

	records := reopened.audit.query("r14free", 10)
	ranFree := false
	for _, rec := range records {
		if rec.Kind == "schedule" && rec.Name == "free-job" && rec.OK {
			ranFree = true
			break
		}
	}
	if !ranFree {
		t.Fatalf("expected r14free schedule to run while r14busy was locked, audit=%+v", records)
	}
}

func TestRound15LifecycleTxRecoveryReinstallCleanupAsyncTicksAndStoppedSnapshot(t *testing.T) {
	pluginsDir := t.TempDir()
	dataDir := t.TempDir()
	t.Cleanup(func() {
		_ = os.Chmod(filepath.Join(dataDir, "installed"), 0o700)
		_ = os.Chmod(dataDir, 0o700)
	})

	makeToolPluginSrc := func(id, version, workerCode string, caps []string) string {
		dir := t.TempDir()
		capsJSON, _ := json.Marshal(caps)
		manifest := fmt.Sprintf(`{
			"api": 2,
			"id": %q,
			"name": %q,
			"version": %q,
			"kind": "functional",
			"description": "Round 15 test plugin",
			"icon": "puzzle",
			"worker": "worker.js",
			"capabilities": %s,
			"contributes": {
				"tools": [
					{
						"name": "ping",
						"title": "Ping",
						"description": "Ping tool",
						"readOnly": true,
						"inputSchema": { "type": "object", "properties": {} }
					}
				]
			}
		}`, id, "Plugin "+id, version, string(capsJSON))
		if err := os.WriteFile(filepath.Join(dir, "plugin.json"), []byte(manifest), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "worker.js"), []byte(workerCode), 0o600); err != nil {
			t.Fatal(err)
		}
		return dir
	}

	var eventMu sync.Mutex
	var events []string
	h, err := newHostWithOptions(pluginsDir, dataDir, "", "UTC", hostOptions{
		onEvent: func(event string, _ any) {
			eventMu.Lock()
			events = append(events, event)
			eventMu.Unlock()
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	liveSrc := makeToolPluginSrc("r15live", "1.0.0", `export const tools = { ping: async () => ({ v: 1 }) };`, []string{"agent.tools", "storage"})
	installLive, _ := json.Marshal(map[string]any{"sourceDir": liveSrc, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installLive}); resp.Error != nil {
		t.Fatalf("install r15live failed: %+v", resp.Error)
	}
	invokeLive, _ := json.Marshal(map[string]any{"name": "r15live__ping", "input": map[string]any{}})
	if resp := h.dispatch(t.Context(), request{Method: "tools.invoke", Params: invokeLive}); resp.Error != nil {
		t.Fatalf("invoke r15live__ping failed: %+v", resp.Error)
	}
	h.mu.Lock()
	liveBefore := h.findFunctionalLocked("r15live").snapshot.State
	h.mu.Unlock()
	if liveBefore != "running" {
		t.Fatalf("expected r15live running after tools.invoke, got %q", liveBefore)
	}
	liveDataFile := filepath.Join(dataDir, "r15live", "storage.json")
	if err := os.MkdirAll(filepath.Dir(liveDataFile), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(liveDataFile, []byte(`{"old":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	eventMu.Lock()
	eventsBeforeFail := len(events)
	eventMu.Unlock()
	if err := os.Chmod(dataDir, 0o500); err != nil {
		t.Fatal(err)
	}
	uninstallLiveParams, _ := json.Marshal(map[string]any{"pluginId": "r15live", "deleteData": true})
	failUninstall := h.dispatch(t.Context(), request{Method: "plugins.uninstall", Params: uninstallLiveParams})
	if err := os.Chmod(dataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if failUninstall.Error == nil {
		t.Fatal("expected uninstall r15live to fail while dataDir is read-only")
	}
	h.mu.Lock()
	liveEntry := h.findFunctionalLocked("r15live")
	liveAfterState := liveEntry.snapshot.State
	liveWorkerNil := liveEntry.worker == nil
	h.mu.Unlock()
	if !liveWorkerNil || liveAfterState != "stopped" {
		t.Fatalf("expected failed uninstall after closing worker to report state=stopped and worker=nil, got state=%q workerNil=%v", liveAfterState, liveWorkerNil)
	}
	eventMu.Lock()
	eventsAfterFail := len(events)
	eventMu.Unlock()
	if eventsAfterFail <= eventsBeforeFail {
		t.Fatalf("expected snapshotChanged broadcast when failed uninstall closed running worker")
	}

	rbTarget := filepath.Join(h.installedDir, "r15live")
	rbRem, err := beginDirectoryRemove(rbTarget, h.installedDir, "r15live")
	if err != nil {
		t.Fatal(err)
	}
	rbTxOp := newOpID()
	if err := writeLifecycleTx(dataDir, lifecycleTx{
		OpID:        rbTxOp,
		Kind:        "uninstall",
		PluginID:    "r15live",
		TargetDir:   rbRem.targetDir,
		BackupDir:   rbRem.backupDir,
		BackupTrash: rbRem.trashParent,
	}); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(rbTarget, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(rbTarget, "blocker.txt"), []byte("block"), 0o600); err != nil {
		t.Fatal(err)
	}
	if rbRem.rollback() == nil {
		t.Fatal("expected rollback into non-empty blocker to fail")
	}

	legacyCacheDir := filepath.Join(h.installedDir, "cache")
	if err := os.MkdirAll(legacyCacheDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(legacyCacheDir, "plugin.json"), []byte(`{
		"api": 2,
		"id": "cache",
		"name": "Unregistered Cache",
		"version": "1.0.0",
		"kind": "functional",
		"description": "Unregistered legacy local plugin",
		"icon": "puzzle",
		"worker": "worker.js",
		"capabilities": ["storage"],
		"contributes": {}
	}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(legacyCacheDir, "worker.js"), []byte(`export const tools = {};`), 0o600); err != nil {
		t.Fatal(err)
	}
	legacyCacheData := filepath.Join(dataDir, "cache", "storage.json")
	if err := os.MkdirAll(filepath.Dir(legacyCacheData), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(legacyCacheData, []byte(`{"cacheData":42}`), 0o600); err != nil {
		t.Fatal(err)
	}
	cacheInstallRem, err := beginDirectoryRemove(legacyCacheDir, h.installedDir, "cache")
	if err != nil {
		t.Fatal(err)
	}
	cacheDataRem, err := beginDirectoryRemove(filepath.Join(dataDir, "cache"), dataDir, "cache")
	if err != nil {
		t.Fatal(err)
	}
	if err := writeLifecycleTx(dataDir, lifecycleTx{
		OpID:          newOpID(),
		Kind:          "uninstall",
		PluginID:      "cache",
		TargetDir:     cacheInstallRem.targetDir,
		BackupDir:     cacheInstallRem.backupDir,
		BackupTrash:   cacheInstallRem.trashParent,
		DataDir:       cacheDataRem.targetDir,
		DataBackupDir: cacheDataRem.backupDir,
		DataTrash:     cacheDataRem.trashParent,
	}); err != nil {
		t.Fatal(err)
	}

	reloadSrcV1 := makeToolPluginSrc("r15reload", "1.0.0", `export const tools = { ping: async () => ({ v: 1 }) };`, []string{"agent.tools"})
	installReload, _ := json.Marshal(map[string]any{"sourceDir": reloadSrcV1, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installReload}); resp.Error != nil {
		t.Fatalf("install r15reload failed: %+v", resp.Error)
	}
	reloadTarget := filepath.Join(h.installedDir, "r15reload")
	reloadBackup := filepath.Join(h.installedDir, ".backup-r15reload.simcrash")
	if err := os.Rename(reloadTarget, reloadBackup); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(reloadTarget, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(reloadTarget, "plugin.json"), []byte(`{
		"api": 2,
		"id": "r15reload",
		"name": "Plugin r15reload",
		"version": "2.0.0",
		"kind": "functional",
		"description": "Uncommitted V2",
		"icon": "puzzle",
		"worker": "worker.js",
		"capabilities": ["agent.tools"],
		"contributes": { "tools": [{ "name": "ping", "title": "Ping", "description": "Ping", "readOnly": true, "inputSchema": { "type": "object", "properties": {} } }] }
	}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(reloadTarget, "worker.js"), []byte(`export const tools = { ping: async () => ({ v: 2 }) };`), 0o600); err != nil {
		t.Fatal(err)
	}
	reloadFP, err := hashDir(reloadTarget)
	if err != nil {
		t.Fatal(err)
	}
	if err := writeLifecycleTx(dataDir, lifecycleTx{
		OpID:              newOpID(),
		Kind:              "reload",
		PluginID:          "r15reload",
		TargetDir:         reloadTarget,
		StagedFingerprint: reloadFP,
		BackupDir:         reloadBackup,
	}); err != nil {
		t.Fatal(err)
	}

	reinstSrc := makeToolPluginSrc("r15reinst", "1.0.0", `export const tools = { ping: async () => ({ v: 1 }) };`, []string{"agent.tools", "storage"})
	installReinst, _ := json.Marshal(map[string]any{"sourceDir": reinstSrc, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installReinst}); resp.Error != nil {
		t.Fatalf("install r15reinst failed: %+v", resp.Error)
	}
	oldReinstTrash := filepath.Join(dataDir, ".uninstall-r15reinst.stale")
	if err := os.MkdirAll(filepath.Join(oldReinstTrash, "plugin"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(oldReinstTrash, "plugin", "storage.json"), []byte(`{"deleted":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	h.mu.Lock()
	h.registry.CommittedCleanups = append(h.registry.CommittedCleanups, oldReinstTrash)
	if err := h.saveRegistryLocked(); err != nil {
		h.mu.Unlock()
		t.Fatal(err)
	}
	h.mu.Unlock()

	legacyStoragePath := filepath.Join(h.installedDir, "storage.json")
	if err := os.WriteFile(legacyStoragePath, []byte(`{"legacy":"installed"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	legacyRem, err := prepareLegacyFilesRemove(h.installedDir, []string{"storage.json", "schedules.json"})
	if err != nil {
		t.Fatal(err)
	}
	if err := legacyRem.execute(); err != nil {
		t.Fatal(err)
	}
	if _, statErr := os.Stat(legacyStoragePath); !os.IsNotExist(statErr) {
		t.Fatalf("expected legacy storage.json moved to staging, err=%v", statErr)
	}
	if err := legacyRem.rollback(); err != nil {
		t.Fatal(err)
	}
	if _, statErr := os.Stat(legacyStoragePath); statErr != nil {
		t.Fatalf("expected legacy storage.json restored after rollback, err=%v", statErr)
	}
	legacyRem2, err := prepareLegacyFilesRemove(h.installedDir, []string{"storage.json"})
	if err != nil {
		t.Fatal(err)
	}
	if err := legacyRem2.execute(); err != nil {
		t.Fatal(err)
	}
	h.mu.Lock()
	h.registry.CommittedCleanups = append(h.registry.CommittedCleanups, legacyRem2.trashPath())
	if err := h.saveRegistryLocked(); err != nil {
		h.mu.Unlock()
		t.Fatal(err)
	}
	h.mu.Unlock()

	h.close()

	reopened, err := newHost(pluginsDir, dataDir, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.close()

	if _, statErr := os.Stat(filepath.Join(rbRem.backupDir, "plugin.json")); statErr != nil {
		t.Fatalf("expected failed-rollback backup to survive restart when blocker exists, err=%v", statErr)
	}
	if _, statErr := os.Stat(lifecycleTxPath(dataDir, rbTxOp)); statErr != nil {
		t.Fatalf("expected failed-rollback lifecycle tx to remain on disk until resolved, err=%v", statErr)
	}
	reopened.mu.Lock()
	restoredCache := reopened.findFunctionalLocked("cache") != nil
	reloadedEntry := reopened.findFunctionalLocked("r15reload")
	reloadedVersion := ""
	if reloadedEntry != nil {
		reloadedVersion = reloadedEntry.manifest.Version
	}
	reopened.mu.Unlock()
	if !restoredCache {
		t.Fatal("expected unregistered legacy 'cache' plugin to be restored after interrupted uninstall")
	}
	if _, statErr := os.Stat(legacyCacheData); statErr != nil {
		t.Fatalf("expected unregistered legacy 'cache' data to be restored after interrupted uninstall, err=%v", statErr)
	}
	if reloadedVersion != "1.0.0" {
		t.Fatalf("expected uncommitted reload V2 to roll back to V1 on restart, got version=%q", reloadedVersion)
	}
	if _, statErr := os.Stat(filepath.Join(dataDir, "r15reinst", "storage.json")); !os.IsNotExist(statErr) {
		t.Fatalf("expected committed uninstall trash NOT to be resurrected after reinstall+restart, err=%v", statErr)
	}
	if _, statErr := os.Stat(oldReinstTrash); !os.IsNotExist(statErr) {
		t.Fatalf("expected committed pending cleanup dir to be deleted on restart, err=%v", statErr)
	}
	if _, statErr := os.Stat(legacyRem2.trashPath()); !os.IsNotExist(statErr) {
		t.Fatalf("expected staged legacy installed files trash to be deleted on restart, err=%v", statErr)
	}

	asyncPluginsDir := t.TempDir()
	asyncDataDir := t.TempDir()
	var clockMu sync.Mutex
	baseTime := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	currentNow := baseTime
	asyncHost, err := newHostWithOptions(asyncPluginsDir, asyncDataDir, "", "UTC", hostOptions{
		scheduleInterval: 30 * time.Millisecond,
		now: func() time.Time {
			clockMu.Lock()
			defer clockMu.Unlock()
			return currentNow
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer asyncHost.close()

	slowSrc := makeToolPluginSrc(
		"r15slow",
		"1.0.0",
		`export const tools = { ping: async () => ({ slow: true }) }; export const onSchedule = async () => { const end = Date.now() + 700; while (Date.now() < end) {} return { slow: true }; };`,
		[]string{"schedule", "agent.tools"},
	)
	fastSrc := makeToolPluginSrc(
		"r15fast",
		"1.0.0",
		`export const tools = { ping: async () => ({ fast: true }) }; export const onSchedule = async () => ({ fast: true });`,
		[]string{"schedule", "agent.tools"},
	)
	installSlow, _ := json.Marshal(map[string]any{"sourceDir": slowSrc, "approveCapabilities": true})
	installFast, _ := json.Marshal(map[string]any{"sourceDir": fastSrc, "approveCapabilities": true})
	if resp := asyncHost.dispatch(t.Context(), request{Method: "plugins.install", Params: installSlow}); resp.Error != nil {
		t.Fatalf("install r15slow failed: %+v", resp.Error)
	}
	if resp := asyncHost.dispatch(t.Context(), request{Method: "plugins.install", Params: installFast}); resp.Error != nil {
		t.Fatalf("install r15fast failed: %+v", resp.Error)
	}
	asyncHost.mu.Lock()
	slowEntry := asyncHost.findFunctionalLocked("r15slow")
	fastEntry := asyncHost.findFunctionalLocked("r15fast")
	asyncHost.mu.Unlock()

	slowEntry.schedule.mu.Lock()
	slowEntry.schedule.items["slow-job"] = scheduleEntry{
		ID:      "slow-job",
		At:      baseTime.Add(-time.Second).UTC().Format(time.RFC3339),
		Payload: json.RawMessage(`{}`),
	}
	slowEntry.schedule.loaded = true
	_ = slowEntry.schedule.persistLocked(slowEntry.schedule.items)
	slowEntry.schedule.mu.Unlock()

	fastEntry.schedule.mu.Lock()
	fastEntry.schedule.items["fast-job"] = scheduleEntry{
		ID:      "fast-job",
		At:      baseTime.Add(5 * time.Second).UTC().Format(time.RFC3339),
		Payload: json.RawMessage(`{}`),
	}
	fastEntry.schedule.loaded = true
	_ = fastEntry.schedule.persistLocked(fastEntry.schedule.items)
	fastEntry.schedule.mu.Unlock()

	slowStarted := false
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if slowEntry.opMu.TryLock() {
			slowEntry.opMu.Unlock()
			time.Sleep(10 * time.Millisecond)
			continue
		}
		slowStarted = true
		break
	}
	if !slowStarted {
		t.Fatal("expected r15slow schedule to start on scheduleLoop tick")
	}

	clockMu.Lock()
	currentNow = baseTime.Add(10 * time.Second)
	clockMu.Unlock()

	fastFinishedWhileSlowRunning := false
	fastDeadline := time.Now().Add(450 * time.Millisecond)
	for time.Now().Before(fastDeadline) {
		for _, rec := range asyncHost.audit.query("r15fast", 10) {
			if rec.Kind == "schedule" && rec.Name == "fast-job" && rec.OK {
				fastFinishedWhileSlowRunning = true
				break
			}
		}
		if fastFinishedWhileSlowRunning {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !fastFinishedWhileSlowRunning {
		t.Fatalf("expected r15fast due on later tick to complete promptly while r15slow was still running")
	}
}

func TestRound16WalSupersedeFingerprintCommittedOpsAndPreWalBackupUpgrade(t *testing.T) {
	pluginsDir := t.TempDir()
	dataDir := t.TempDir()

	makeSimpleSrc := func(id, version string) string {
		dir := t.TempDir()
		manifest := fmt.Sprintf(`{
			"api": 2,
			"id": %q,
			"name": %q,
			"version": %q,
			"kind": "functional",
			"description": "Round 16 test plugin",
			"icon": "puzzle",
			"worker": "worker.js",
			"capabilities": ["storage"],
			"contributes": {}
		}`, id, "Plugin "+id, version)
		if err := os.WriteFile(filepath.Join(dir, "plugin.json"), []byte(manifest), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "worker.js"), []byte(`export const tools = {};`), 0o600); err != nil {
			t.Fatal(err)
		}
		return dir
	}

	h, err := newHost(pluginsDir, dataDir, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}

	for _, id := range []string{"r16retry", "r16blocker", "r16commit1", "r16prewalu", "r16prewalr"} {
		src := makeSimpleSrc(id, "1.0.0")
		params, _ := json.Marshal(map[string]any{"sourceDir": src, "approveCapabilities": true})
		if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: params}); resp.Error != nil {
			t.Fatalf("install %s failed: %+v", id, resp.Error)
		}
	}

	retryTarget := filepath.Join(h.installedDir, "r16retry")
	retryRem, err := beginDirectoryRemove(retryTarget, h.installedDir, "r16retry")
	if err != nil {
		t.Fatal(err)
	}
	retryOldOp := newOpID()
	if err := writeLifecycleTx(dataDir, lifecycleTx{
		OpID:        retryOldOp,
		Kind:        "uninstall",
		PluginID:    "r16retry",
		TargetDir:   retryRem.targetDir,
		BackupDir:   retryRem.backupDir,
		BackupTrash: retryRem.trashParent,
	}); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(retryTarget, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(retryTarget, "blocker.txt"), []byte("blocker"), 0o600); err != nil {
		t.Fatal(err)
	}
	if retryRem.rollback() == nil {
		t.Fatal("expected initial rollback for r16retry to fail behind blocker")
	}
	uninstallRetryParams, _ := json.Marshal(map[string]any{"pluginId": "r16retry", "deleteData": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.uninstall", Params: uninstallRetryParams}); resp.Error != nil {
		t.Fatalf("retry uninstall r16retry failed: %+v", resp.Error)
	}
	if _, statErr := os.Stat(lifecycleTxPath(dataDir, retryOldOp)); !os.IsNotExist(statErr) {
		t.Fatalf("expected superseded WAL %s to be deleted after successful uninstall retry, err=%v", retryOldOp, statErr)
	}

	blockerTarget := filepath.Join(h.installedDir, "r16blocker")
	blockerBackup := filepath.Join(h.installedDir, ".backup-r16blocker.simswap")
	if err := os.Rename(blockerTarget, blockerBackup); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(blockerTarget, 0o700); err != nil {
		t.Fatal(err)
	}
	blockerFile := filepath.Join(blockerTarget, "foreign.txt")
	if err := os.WriteFile(blockerFile, []byte("foreign-user-data"), 0o600); err != nil {
		t.Fatal(err)
	}
	stagedV2Dir := makeSimpleSrc("r16blocker", "2.0.0")
	stagedV2FP, err := hashDir(stagedV2Dir)
	if err != nil {
		t.Fatal(err)
	}
	blockerOp := newOpID()
	if err := writeLifecycleTx(dataDir, lifecycleTx{
		OpID:              blockerOp,
		Kind:              "reload",
		PluginID:          "r16blocker",
		TargetDir:         blockerTarget,
		StagedFingerprint: stagedV2FP,
		BackupDir:         blockerBackup,
	}); err != nil {
		t.Fatal(err)
	}

	commit1Target := filepath.Join(h.installedDir, "r16commit1")
	commit1FP, err := hashDir(commit1Target)
	if err != nil {
		t.Fatal(err)
	}
	leftoverInstallOp := newOpID()
	if err := writeLifecycleTx(dataDir, lifecycleTx{
		OpID:              leftoverInstallOp,
		Kind:              "install",
		PluginID:          "r16commit1",
		TargetDir:         commit1Target,
		StagedFingerprint: commit1FP,
	}); err != nil {
		t.Fatal(err)
	}
	h.mu.Lock()
	h.registry.CommittedOps = append(h.registry.CommittedOps, leftoverInstallOp)
	h.registry.LastCommittedOp = leftoverInstallOp
	if err := h.saveRegistryLocked(); err != nil {
		h.mu.Unlock()
		t.Fatal(err)
	}
	h.mu.Unlock()

	otherSrc := makeSimpleSrc("r16commit2", "1.0.0")
	installOtherParams, _ := json.Marshal(map[string]any{"sourceDir": otherSrc, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installOtherParams}); resp.Error != nil {
		t.Fatalf("install r16commit2 failed: %+v", resp.Error)
	}

	preWalUninstallData := filepath.Join(dataDir, "r16prewalu", "storage.json")
	if err := os.MkdirAll(filepath.Dir(preWalUninstallData), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(preWalUninstallData, []byte(`{"prewal":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := beginDirectoryRemove(filepath.Join(h.installedDir, "r16prewalu"), h.installedDir, "r16prewalu"); err != nil {
		t.Fatal(err)
	}
	if _, err := beginDirectoryRemove(filepath.Join(dataDir, "r16prewalu"), dataDir, "r16prewalu"); err != nil {
		t.Fatal(err)
	}
	preWalReloadTarget := filepath.Join(h.installedDir, "r16prewalr")
	preWalReloadBackup := filepath.Join(h.installedDir, ".backup-r16prewalr.legacy9009327")
	if err := os.Rename(preWalReloadTarget, preWalReloadBackup); err != nil {
		t.Fatal(err)
	}

	h.close()

	reopened, err := newHost(pluginsDir, dataDir, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.close()

	reopened.mu.Lock()
	retryResurrected := reopened.findFunctionalLocked("r16retry") != nil
	commit1Alive := reopened.findFunctionalLocked("r16commit1") != nil
	preWalUninstallAlive := reopened.findFunctionalLocked("r16prewalu") != nil
	preWalReloadAlive := reopened.findFunctionalLocked("r16prewalr") != nil
	reopened.mu.Unlock()

	if retryResurrected {
		t.Fatal("expected superseded failed uninstall WAL NOT to resurrect r16retry after successful uninstall retry")
	}
	if _, statErr := os.Stat(retryTarget); !os.IsNotExist(statErr) {
		t.Fatalf("expected r16retry directory to remain absent after restart, err=%v", statErr)
	}
	if _, statErr := os.Stat(blockerFile); statErr != nil {
		t.Fatalf("expected foreign blocker file to be preserved on reload recovery, err=%v", statErr)
	}
	if _, statErr := os.Stat(filepath.Join(blockerBackup, "plugin.json")); statErr != nil {
		t.Fatalf("expected original V1 backup to be preserved when blocker mismatches fingerprint, err=%v", statErr)
	}
	if !commit1Alive {
		t.Fatal("expected committed install r16commit1 to survive restart even when leftover WAL outlived LastCommittedOp")
	}
	if _, statErr := os.Stat(lifecycleTxPath(dataDir, leftoverInstallOp)); !os.IsNotExist(statErr) {
		t.Fatalf("expected leftover committed install WAL to be cleaned on restart, err=%v", statErr)
	}
	if !preWalUninstallAlive {
		t.Fatal("expected pre-WAL .uninstall-* backup for registered plugin r16prewalu to be restored on upgrade restart")
	}
	if _, statErr := os.Stat(preWalUninstallData); statErr != nil {
		t.Fatalf("expected pre-WAL .uninstall-* data backup for r16prewalu to be restored on upgrade restart, err=%v", statErr)
	}
	if !preWalReloadAlive {
		t.Fatal("expected pre-WAL .backup-* directory for registered plugin r16prewalr to be restored on upgrade restart")
	}
}

func TestRound17PackageOnlySupersedeMissingTargetReloadLegacyInstallIdentityCopyAndPreWalCleanup(t *testing.T) {
	pluginsDir := t.TempDir()
	dataDir := t.TempDir()

	makeSimpleSrc := func(id, version string, caps []string) string {
		dir := t.TempDir()
		capsJSON, _ := json.Marshal(caps)
		manifest := fmt.Sprintf(`{
			"api": 2,
			"id": %q,
			"name": %q,
			"version": %q,
			"kind": "functional",
			"description": "Round 17 test plugin",
			"icon": "puzzle",
			"worker": "worker.js",
			"capabilities": %s,
			"contributes": {}
		}`, id, "Plugin "+id, version, string(capsJSON))
		if err := os.WriteFile(filepath.Join(dir, "plugin.json"), []byte(manifest), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "worker.js"), []byte(`export const tools = {};`), 0o600); err != nil {
			t.Fatal(err)
		}
		return dir
	}

	h, err := newHost(pluginsDir, dataDir, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}

	keepDataSrc := makeSimpleSrc("r17keepdata", "1.0.0", []string{"storage"})
	installKeep, _ := json.Marshal(map[string]any{"sourceDir": keepDataSrc, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installKeep}); resp.Error != nil {
		t.Fatalf("install r17keepdata failed: %+v", resp.Error)
	}
	keepDataDir := filepath.Join(dataDir, "r17keepdata")
	keepDataFile := filepath.Join(keepDataDir, "storage.json")
	if err := os.MkdirAll(keepDataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keepDataFile, []byte(`{"precious":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	keepPkgRem, err := beginDirectoryRemove(filepath.Join(h.installedDir, "r17keepdata"), h.installedDir, "r17keepdata")
	if err != nil {
		t.Fatal(err)
	}
	keepDataRem, err := beginDirectoryRemove(keepDataDir, dataDir, "r17keepdata")
	if err != nil {
		t.Fatal(err)
	}
	keepOldOp := newOpID()
	if err := writeLifecycleTx(dataDir, lifecycleTx{
		OpID:          keepOldOp,
		Kind:          "uninstall",
		PluginID:      "r17keepdata",
		TargetDir:     keepPkgRem.targetDir,
		BackupDir:     keepPkgRem.backupDir,
		BackupTrash:   keepPkgRem.trashParent,
		DataDir:       keepDataRem.targetDir,
		DataBackupDir: keepDataRem.backupDir,
		DataTrash:     keepDataRem.trashParent,
	}); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(h.installedDir, "r17keepdata"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(h.installedDir, "r17keepdata", "blocker.txt"), []byte("b"), 0o600); err != nil {
		t.Fatal(err)
	}
	uninstallKeepDataFalse, _ := json.Marshal(map[string]any{"pluginId": "r17keepdata", "deleteData": false})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.uninstall", Params: uninstallKeepDataFalse}); resp.Error != nil {
		t.Fatalf("retry uninstall(deleteData=false) failed: %+v", resp.Error)
	}
	if _, statErr := os.Stat(keepDataFile); statErr != nil {
		t.Fatalf("expected retained storage.json to be restored immediately when retry uninstall had deleteData=false, err=%v", statErr)
	}

	missTargetSrc := makeSimpleSrc("r17missreload", "1.0.0", []string{})
	installMiss, _ := json.Marshal(map[string]any{"sourceDir": missTargetSrc, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installMiss}); resp.Error != nil {
		t.Fatalf("install r17missreload failed: %+v", resp.Error)
	}
	missTargetDir := filepath.Join(h.installedDir, "r17missreload")
	if err := os.RemoveAll(missTargetDir); err != nil {
		t.Fatal(err)
	}
	missV2Dir := makeSimpleSrc("r17missreload", "2.0.0", []string{})
	if err := os.Rename(missV2Dir, missTargetDir); err != nil {
		t.Fatal(err)
	}
	if _, err := writeStageIdentity(missTargetDir); err != nil {
		t.Fatal(err)
	}
	missFP, err := hashDir(missTargetDir)
	if err != nil {
		t.Fatal(err)
	}
	missID, err := dirIdentity(missTargetDir)
	if err != nil {
		t.Fatal(err)
	}
	if err := writeLifecycleTx(dataDir, lifecycleTx{
		OpID:              newOpID(),
		Kind:              "reload",
		PluginID:          "r17missreload",
		TargetDir:         missTargetDir,
		StagedFingerprint: missFP,
		StagedIdentity:    missID,
		BackupDir:         filepath.Join(h.installedDir, ".backup-r17missreload.nevercreated"),
	}); err != nil {
		t.Fatal(err)
	}

	legacyInstallTarget := filepath.Join(h.installedDir, "r17legacyinst")
	legacyInstallSrc := makeSimpleSrc("r17legacyinst", "1.0.0", []string{})
	if err := os.Rename(legacyInstallSrc, legacyInstallTarget); err != nil {
		t.Fatal(err)
	}
	if err := writeLifecycleTx(dataDir, lifecycleTx{
		OpID:      newOpID(),
		Kind:      "install",
		PluginID:  "r17legacyinst",
		TargetDir: legacyInstallTarget,
	}); err != nil {
		t.Fatal(err)
	}

	copyTarget := filepath.Join(h.installedDir, "r17samecopy")
	origStaged := makeSimpleSrc("r17samecopy", "2.0.0", []string{})
	if _, err := writeStageIdentity(origStaged); err != nil {
		t.Fatal(err)
	}
	origStagedFP, err := hashDir(origStaged)
	if err != nil {
		t.Fatal(err)
	}
	origStagedID, err := dirIdentity(origStaged)
	if err != nil {
		t.Fatal(err)
	}
	replacementCopy := makeSimpleSrc("r17samecopy", "2.0.0", []string{})
	if err := os.Rename(replacementCopy, copyTarget); err != nil {
		t.Fatal(err)
	}
	copyBackup := filepath.Join(h.installedDir, ".backup-r17samecopy.orig")
	if err := os.MkdirAll(copyBackup, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(copyBackup, "plugin.json"), []byte(`{"v":1}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := writeLifecycleTx(dataDir, lifecycleTx{
		OpID:              newOpID(),
		Kind:              "reload",
		PluginID:          "r17samecopy",
		TargetDir:         copyTarget,
		StagedFingerprint: origStagedFP,
		StagedIdentity:    origStagedID,
		BackupDir:         copyBackup,
	}); err != nil {
		t.Fatal(err)
	}

	preWalCommittedTrash := filepath.Join(dataDir, ".uninstall-r17prewalgone.old")
	if err := os.MkdirAll(filepath.Join(preWalCommittedTrash, "plugin"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(preWalCommittedTrash, "plugin", "storage.json"), []byte(`{"stale":true}`), 0o600); err != nil {
		t.Fatal(err)
	}

	legacyCommittedOp := newOpID()
	legacyCommittedSrc := makeSimpleSrc("r17legacyop", "1.0.0", []string{})
	installLegacyOp, _ := json.Marshal(map[string]any{"sourceDir": legacyCommittedSrc, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installLegacyOp}); resp.Error != nil {
		t.Fatalf("install r17legacyop failed: %+v", resp.Error)
	}
	legacyOpTarget := filepath.Join(h.installedDir, "r17legacyop")
	legacyOpFP, err := hashDir(legacyOpTarget)
	if err != nil {
		t.Fatal(err)
	}
	legacyOpID, err := dirIdentity(legacyOpTarget)
	if err != nil {
		t.Fatal(err)
	}
	if err := writeLifecycleTx(dataDir, lifecycleTx{
		OpID:              legacyCommittedOp,
		Kind:              "install",
		PluginID:          "r17legacyop",
		TargetDir:         legacyOpTarget,
		StagedFingerprint: legacyOpFP,
		StagedIdentity:    legacyOpID,
	}); err != nil {
		t.Fatal(err)
	}
	h.mu.Lock()
	h.registry.LastCommittedOp = legacyCommittedOp
	h.registry.CommittedOps = nil
	if err := h.saveRegistryLocked(); err != nil {
		h.mu.Unlock()
		t.Fatal(err)
	}
	h.mu.Unlock()
	nextOpSrc := makeSimpleSrc("r17nextop", "1.0.0", []string{})
	installNextOp, _ := json.Marshal(map[string]any{"sourceDir": nextOpSrc, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installNextOp}); resp.Error != nil {
		t.Fatalf("install r17nextop failed: %+v", resp.Error)
	}

	h.close()

	reopened, err := newHost(pluginsDir, dataDir, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.close()

	reopened.mu.Lock()
	keepResurrected := reopened.findFunctionalLocked("r17keepdata") != nil
	missReloadLoaded := reopened.findFunctionalLocked("r17missreload") != nil
	legacyInstallLoaded := reopened.findFunctionalLocked("r17legacyinst") != nil
	legacyOpAlive := reopened.findFunctionalLocked("r17legacyop") != nil
	reopened.mu.Unlock()

	if keepResurrected {
		t.Fatal("expected superseded package WAL NOT to resurrect r17keepdata")
	}
	if _, statErr := os.Stat(keepDataFile); statErr != nil {
		t.Fatalf("expected r17keepdata storage.json to be restored when retry uninstall kept data, err=%v", statErr)
	}
	if missReloadLoaded {
		t.Fatal("expected uncommitted reload promoted into missing target NOT to load on restart")
	}
	if _, statErr := os.Stat(missTargetDir); !os.IsNotExist(statErr) {
		t.Fatalf("expected uncommitted reload target without backup to be removed, err=%v", statErr)
	}
	if legacyInstallLoaded {
		t.Fatal("expected legacy 3420cae uncommitted install WAL without fingerprint NOT to activate plugin")
	}
	if _, statErr := os.Stat(filepath.Join(copyTarget, "plugin.json")); statErr != nil {
		t.Fatalf("expected replacement copy with identical files but different inode to be preserved, err=%v", statErr)
	}
	if _, statErr := os.Stat(preWalCommittedTrash); !os.IsNotExist(statErr) {
		t.Fatalf("expected pre-WAL committed .uninstall-* trash for unregistered plugin to move out of active data dir, err=%v", statErr)
	}
	quarantinedPreWal := filepath.Join(dataDir, ".quarantine", filepath.Base(preWalCommittedTrash), "plugin", "storage.json")
	if _, statErr := os.Stat(quarantinedPreWal); statErr != nil {
		t.Fatalf("expected pre-WAL ambiguous trash to be quarantined rather than deleted, err=%v", statErr)
	}
	if !legacyOpAlive {
		t.Fatal("expected legacy LastCommittedOp to be preserved in CommittedOps across later lifecycle commits")
	}
	if _, statErr := os.Stat(lifecycleTxPath(dataDir, legacyCommittedOp)); !os.IsNotExist(statErr) {
		t.Fatalf("expected committed legacyCommittedOp WAL to be removed on restart, err=%v", statErr)
	}

	reinstGoneSrc := makeSimpleSrc("r17prewalgone", "1.0.0", []string{"storage"})
	installReinstGone, _ := json.Marshal(map[string]any{"sourceDir": reinstGoneSrc, "approveCapabilities": true})
	if resp := reopened.dispatch(t.Context(), request{Method: "plugins.install", Params: installReinstGone}); resp.Error != nil {
		t.Fatalf("reinstall r17prewalgone failed: %+v", resp.Error)
	}
	if _, statErr := os.Stat(filepath.Join(dataDir, "r17prewalgone", "storage.json")); !os.IsNotExist(statErr) {
		t.Fatalf("expected old deleted pre-WAL data NOT to be resurrected after reinstall, err=%v", statErr)
	}
}

func TestRound18LegacyReloadIdentityQuarantineAndLiveDataRestore(t *testing.T) {
	pluginsDir := t.TempDir()
	dataDir := t.TempDir()

	makeStorageSrc := func(id, version string) string {
		dir := t.TempDir()
		manifest := map[string]any{
			"api":          2,
			"id":           id,
			"name":         "Plugin " + id,
			"version":      version,
			"kind":         "functional",
			"description":  "Round 18 test plugin",
			"icon":         "puzzle",
			"worker":       "worker.js",
			"capabilities": []string{"storage"},
			"contributes":  map[string]any{},
		}
		raw, err := json.Marshal(manifest)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "plugin.json"), raw, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "worker.js"), []byte(`export const tools = {};`), 0o600); err != nil {
			t.Fatal(err)
		}
		return dir
	}

	h, err := newHost(pluginsDir, dataDir, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}

	noIdSrc := makeStorageSrc("r18noidreload", "1.0.0")
	installNoId, _ := json.Marshal(map[string]any{"sourceDir": noIdSrc, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installNoId}); resp.Error != nil {
		t.Fatalf("install r18noidreload failed: %+v", resp.Error)
	}
	noIdTarget := filepath.Join(h.installedDir, "r18noidreload")
	noIdFP, err := hashDir(noIdTarget)
	if err != nil {
		t.Fatal(err)
	}
	noIdOp := newOpID()
	if err := writeLifecycleTx(dataDir, lifecycleTx{
		OpID:              noIdOp,
		Kind:              "reload",
		PluginID:          "r18noidreload",
		TargetDir:         noIdTarget,
		StagedFingerprint: noIdFP,
		BackupDir:         filepath.Join(h.installedDir, ".backup-r18noidreload.nevermoved"),
	}); err != nil {
		t.Fatal(err)
	}

	noIdEmptySrc := makeStorageSrc("r18noidempty", "1.0.0")
	installNoIdEmpty, _ := json.Marshal(map[string]any{"sourceDir": noIdEmptySrc, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installNoIdEmpty}); resp.Error != nil {
		t.Fatalf("install r18noidempty failed: %+v", resp.Error)
	}
	noIdEmptyTarget := filepath.Join(h.installedDir, "r18noidempty")
	noIdEmptyFP, err := hashDir(noIdEmptyTarget)
	if err != nil {
		t.Fatal(err)
	}
	noIdEmptyOp := newOpID()
	if err := writeLifecycleTx(dataDir, lifecycleTx{
		OpID:              noIdEmptyOp,
		Kind:              "reload",
		PluginID:          "r18noidempty",
		TargetDir:         noIdEmptyTarget,
		StagedFingerprint: noIdEmptyFP,
	}); err != nil {
		t.Fatal(err)
	}

	reinstSrc := makeStorageSrc("r18reinstprewal", "1.0.0")
	installReinst, _ := json.Marshal(map[string]any{"sourceDir": reinstSrc, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installReinst}); resp.Error != nil {
		t.Fatalf("install r18reinstprewal failed: %+v", resp.Error)
	}
	reinstPreWalTrash := filepath.Join(dataDir, ".uninstall-r18reinstprewal.old")
	if err := os.MkdirAll(filepath.Join(reinstPreWalTrash, "plugin"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(reinstPreWalTrash, "plugin", "storage.json"), []byte(`{"deleted":true}`), 0o600); err != nil {
		t.Fatal(err)
	}

	unregPkgTrash := filepath.Join(h.installedDir, ".uninstall-r18unreglegacy.old")
	if err := os.MkdirAll(filepath.Join(unregPkgTrash, "plugin"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(unregPkgTrash, "plugin", "plugin.json"), []byte(`{"id":"r18unreglegacy"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	unregDataTrash := filepath.Join(dataDir, ".uninstall-r18unreglegacy.old")
	if err := os.MkdirAll(filepath.Join(unregDataTrash, "plugin"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(unregDataTrash, "plugin", "storage.json"), []byte(`{"legacyOnlyCopy":true}`), 0o600); err != nil {
		t.Fatal(err)
	}

	preWalCrashSrc := makeStorageSrc("r18prewalcrash", "1.0.0")
	installCrash, _ := json.Marshal(map[string]any{"sourceDir": preWalCrashSrc, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installCrash}); resp.Error != nil {
		t.Fatalf("install r18prewalcrash failed: %+v", resp.Error)
	}
	crashDataFile := filepath.Join(dataDir, "r18prewalcrash", "storage.json")
	if err := os.MkdirAll(filepath.Dir(crashDataFile), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(crashDataFile, []byte(`{"crashRecover":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := beginDirectoryRemove(filepath.Join(h.installedDir, "r18prewalcrash"), h.installedDir, "r18prewalcrash"); err != nil {
		t.Fatal(err)
	}
	if _, err := beginDirectoryRemove(filepath.Join(dataDir, "r18prewalcrash"), dataDir, "r18prewalcrash"); err != nil {
		t.Fatal(err)
	}

	liveSrc := makeStorageSrc("r18livekeep", "1.0.0")
	installLive, _ := json.Marshal(map[string]any{"sourceDir": liveSrc, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installLive}); resp.Error != nil {
		t.Fatalf("install r18livekeep failed: %+v", resp.Error)
	}
	liveDataFile := filepath.Join(dataDir, "r18livekeep", "storage.json")
	if err := os.MkdirAll(filepath.Dir(liveDataFile), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(liveDataFile, []byte(`{"liveKeep":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	livePkgRem, err := beginDirectoryRemove(filepath.Join(h.installedDir, "r18livekeep"), h.installedDir, "r18livekeep")
	if err != nil {
		t.Fatal(err)
	}
	liveDataRem, err := beginDirectoryRemove(filepath.Join(dataDir, "r18livekeep"), dataDir, "r18livekeep")
	if err != nil {
		t.Fatal(err)
	}
	if err := writeLifecycleTx(dataDir, lifecycleTx{
		OpID:          newOpID(),
		Kind:          "uninstall",
		PluginID:      "r18livekeep",
		TargetDir:     livePkgRem.targetDir,
		BackupDir:     livePkgRem.backupDir,
		BackupTrash:   livePkgRem.trashParent,
		DataDir:       liveDataRem.targetDir,
		DataBackupDir: liveDataRem.backupDir,
		DataTrash:     liveDataRem.trashParent,
	}); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(h.installedDir, "r18livekeep"), 0o700); err != nil {
		t.Fatal(err)
	}
	uninstallLiveFalse, _ := json.Marshal(map[string]any{"pluginId": "r18livekeep", "deleteData": false})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.uninstall", Params: uninstallLiveFalse}); resp.Error != nil {
		t.Fatalf("uninstall r18livekeep(deleteData=false) failed: %+v", resp.Error)
	}
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installLive}); resp.Error != nil {
		t.Fatalf("same-host reinstall r18livekeep failed: %+v", resp.Error)
	}
	rawLive, err := os.ReadFile(liveDataFile)
	if err != nil || string(rawLive) != `{"liveKeep":true}` {
		t.Fatalf("expected retained storage to be immediately visible after same-host reinstall without restart, raw=%q err=%v", string(rawLive), err)
	}

	blockedSrc := makeStorageSrc("r18blockedkeep", "1.0.0")
	installBlocked, _ := json.Marshal(map[string]any{"sourceDir": blockedSrc, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installBlocked}); resp.Error != nil {
		t.Fatalf("install r18blockedkeep failed: %+v", resp.Error)
	}
	blockedDataFile := filepath.Join(dataDir, "r18blockedkeep", "storage.json")
	if err := os.MkdirAll(filepath.Dir(blockedDataFile), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(blockedDataFile, []byte(`{"blockedKeep":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	blockedPkgRem, err := beginDirectoryRemove(filepath.Join(h.installedDir, "r18blockedkeep"), h.installedDir, "r18blockedkeep")
	if err != nil {
		t.Fatal(err)
	}
	blockedDataRem, err := beginDirectoryRemove(filepath.Join(dataDir, "r18blockedkeep"), dataDir, "r18blockedkeep")
	if err != nil {
		t.Fatal(err)
	}
	blockedOldOp := newOpID()
	if err := writeLifecycleTx(dataDir, lifecycleTx{
		OpID:          blockedOldOp,
		Kind:          "uninstall",
		PluginID:      "r18blockedkeep",
		TargetDir:     blockedPkgRem.targetDir,
		BackupDir:     blockedPkgRem.backupDir,
		BackupTrash:   blockedPkgRem.trashParent,
		DataDir:       blockedDataRem.targetDir,
		DataBackupDir: blockedDataRem.backupDir,
		DataTrash:     blockedDataRem.trashParent,
	}); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(h.installedDir, "r18blockedkeep"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, "r18blockedkeep"), []byte("blocker"), 0o600); err != nil {
		t.Fatal(err)
	}
	uninstallBlockedFalse, _ := json.Marshal(map[string]any{"pluginId": "r18blockedkeep", "deleteData": false})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.uninstall", Params: uninstallBlockedFalse}); resp.Error != nil {
		t.Fatalf("uninstall r18blockedkeep(deleteData=false) failed: %+v", resp.Error)
	}
	if _, statErr := os.Stat(filepath.Join(blockedDataRem.backupDir, "storage.json")); statErr != nil {
		t.Fatalf("expected DataTrash to stay preserved while data dir is blocked, err=%v", statErr)
	}
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installBlocked}); resp.Error == nil {
		t.Fatal("expected plugins.install to fail when retained data backup cannot be restored")
	}
	h.mu.Lock()
	blockedExposedEarly := h.findFunctionalLocked("r18blockedkeep") != nil
	h.mu.Unlock()
	if blockedExposedEarly {
		t.Fatal("expected blocked install NOT to expose plugin while retained data is still in trash")
	}
	if err := os.Remove(filepath.Join(dataDir, "r18blockedkeep")); err != nil {
		t.Fatal(err)
	}
	r18RegPath := filepath.Join(dataDir, "registry.json")
	r18SavedReg, err := os.ReadFile(r18RegPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(r18RegPath); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(r18RegPath, 0o700); err != nil {
		t.Fatal(err)
	}
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installBlocked}); resp.Error == nil {
		t.Fatal("expected install to fail during saveRegistryLocked when registry.json is blocked")
	}
	rawBlockedPreExpose, err := os.ReadFile(blockedDataFile)
	if err != nil || string(rawBlockedPreExpose) != `{"blockedKeep":true}` {
		t.Fatalf("expected installPlugin to restore retained data BEFORE saveRegistryLocked/exposure, raw=%q err=%v", string(rawBlockedPreExpose), err)
	}
	if err := os.RemoveAll(r18RegPath); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(r18RegPath, r18SavedReg, 0o600); err != nil {
		t.Fatal(err)
	}
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installBlocked}); resp.Error != nil {
		t.Fatalf("same-host reinstall r18blockedkeep failed: %+v", resp.Error)
	}
	rawBlocked, err := os.ReadFile(blockedDataFile)
	if err != nil || string(rawBlocked) != `{"blockedKeep":true}` {
		t.Fatalf("expected installPlugin to preserve restored retained data, raw=%q err=%v", string(rawBlocked), err)
	}
	if _, statErr := os.Stat(lifecycleTxPath(dataDir, blockedOldOp)); !os.IsNotExist(statErr) {
		t.Fatalf("expected superseded WAL to be removed after live reinstall restored data, err=%v", statErr)
	}

	commDelSrc := makeStorageSrc("r18commdel", "1.0.0")
	commDelDataTrash, err := os.MkdirTemp(dataDir, ".uninstall-r18commdel.")
	if err != nil {
		t.Fatal(err)
	}
	commDelDataBackup := filepath.Join(commDelDataTrash, "plugin")
	if err := os.MkdirAll(commDelDataBackup, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(commDelDataBackup, "storage.json"), []byte(`{"mustStayDeleted":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	commDelOp := newOpID()
	if err := writeLifecycleTx(dataDir, lifecycleTx{
		OpID:          commDelOp,
		Kind:          "uninstall",
		PluginID:      "r18commdel",
		DataDir:       filepath.Join(dataDir, "r18commdel"),
		DataBackupDir: commDelDataBackup,
		DataTrash:     commDelDataTrash,
	}); err != nil {
		t.Fatal(err)
	}
	h.mu.Lock()
	h.registry.CommittedOps = append(h.registry.CommittedOps, commDelOp)
	h.registry.PendingCleanups = append(h.registry.PendingCleanups, commDelDataTrash)
	if err := h.saveRegistryLocked(); err != nil {
		h.mu.Unlock()
		t.Fatal(err)
	}
	h.mu.Unlock()
	installCommDel, _ := json.Marshal(map[string]any{"sourceDir": commDelSrc, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installCommDel}); resp.Error != nil {
		t.Fatalf("same-host install r18commdel failed: %+v", resp.Error)
	}
	if _, statErr := os.Stat(filepath.Join(dataDir, "r18commdel", "storage.json")); !os.IsNotExist(statErr) {
		t.Fatalf("expected committed deleteData=true trash NOT to be restored by same-host reinstall, err=%v", statErr)
	}
	if _, statErr := os.Stat(commDelDataTrash); !os.IsNotExist(statErr) {
		t.Fatalf("expected committed deleteData=true trash to be cleaned on reinstall, err=%v", statErr)
	}

	reloadKeepSrc := t.TempDir()
	reloadKeepManifest, _ := json.Marshal(map[string]any{
		"api":          2,
		"id":           "r18reloadkeep",
		"name":         "Plugin r18reloadkeep",
		"version":      "1.0.0",
		"kind":         "functional",
		"description":  "Round 18 reload keep plugin",
		"icon":         "puzzle",
		"worker":       "worker.js",
		"capabilities": []string{"storage", "schedule"},
		"contributes":  map[string]any{},
	})
	if err := os.WriteFile(filepath.Join(reloadKeepSrc, "plugin.json"), reloadKeepManifest, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(reloadKeepSrc, "worker.js"), []byte(`export const tools = {};`), 0o600); err != nil {
		t.Fatal(err)
	}
	installReloadKeep, _ := json.Marshal(map[string]any{"sourceDir": reloadKeepSrc, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installReloadKeep}); resp.Error != nil {
		t.Fatalf("install r18reloadkeep failed: %+v", resp.Error)
	}
	reloadKeepDataDir := filepath.Join(dataDir, "r18reloadkeep")
	if err := os.MkdirAll(reloadKeepDataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(reloadKeepDataDir, "storage.json"), []byte(`{"reloadKeep":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(reloadKeepDataDir, "schedules.json"), []byte(`{"job1":{"id":"job1","at":"2099-01-01T00:00:00Z"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	reloadDataRem, err := beginDirectoryRemove(reloadKeepDataDir, dataDir, "r18reloadkeep")
	if err != nil {
		t.Fatal(err)
	}
	reloadKeepOldOp := newOpID()
	if err := writeLifecycleTx(dataDir, lifecycleTx{
		OpID:          reloadKeepOldOp,
		Kind:          "uninstall",
		PluginID:      "r18reloadkeep",
		DataDir:       reloadDataRem.targetDir,
		DataBackupDir: reloadDataRem.backupDir,
		DataTrash:     reloadDataRem.trashParent,
	}); err != nil {
		t.Fatal(err)
	}
	h.mu.Lock()
	reloadKeepEntry := h.findFunctionalLocked("r18reloadkeep")
	h.mu.Unlock()
	if reloadKeepEntry == nil || reloadKeepEntry.schedule == nil {
		t.Fatal("expected r18reloadkeep schedule handle to exist")
	}
	reloadKeepEntry.schedule.mu.Lock()
	_ = reloadKeepEntry.schedule.loadLocked()
	reloadKeepEntry.schedule.mu.Unlock()
	reloadKeepParams, _ := json.Marshal(map[string]any{"pluginId": "r18reloadkeep"})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.reload", Params: reloadKeepParams}); resp.Error != nil {
		t.Fatalf("reload r18reloadkeep failed: %+v", resp.Error)
	}
	rawReloadKeep, err := os.ReadFile(filepath.Join(reloadKeepDataDir, "storage.json"))
	if err != nil || string(rawReloadKeep) != `{"reloadKeep":true}` {
		t.Fatalf("expected reloadPlugin to restore retained storage.json before exposing plugin, raw=%q err=%v", string(rawReloadKeep), err)
	}
	h.mu.Lock()
	reloadKeepAfter := h.findFunctionalLocked("r18reloadkeep")
	h.mu.Unlock()
	reloadKeepAfter.schedule.mu.Lock()
	_ = reloadKeepAfter.schedule.loadLocked()
	_, hasJob1 := reloadKeepAfter.schedule.items["job1"]
	reloadKeepAfter.schedule.mu.Unlock()
	if !hasJob1 {
		t.Fatal("expected reloadPlugin to refresh pluginScheduler from restored schedules.json")
	}
	if _, statErr := os.Stat(lifecycleTxPath(dataDir, reloadKeepOldOp)); !os.IsNotExist(statErr) {
		t.Fatalf("expected superseded WAL to be removed after reloadPlugin restored data, err=%v", statErr)
	}

	h.close()

	reopened, err := newHost(pluginsDir, dataDir, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.close()

	reopened.mu.Lock()
	noIdAlive := reopened.findFunctionalLocked("r18noidreload") != nil
	noIdEmptyAlive := reopened.findFunctionalLocked("r18noidempty") != nil
	crashAlive := reopened.findFunctionalLocked("r18prewalcrash") != nil
	reopened.mu.Unlock()

	if !noIdAlive {
		t.Fatal("expected working plugin with legacy identity-less reload WAL and nonexistent backup to be preserved")
	}
	if _, statErr := os.Stat(lifecycleTxPath(dataDir, noIdOp)); !os.IsNotExist(statErr) {
		t.Fatalf("expected legacy identity-less reload WAL to be cleaned after preserving target, err=%v", statErr)
	}
	if !noIdEmptyAlive {
		t.Fatal("expected working plugin with legacy identity-less reload WAL and empty BackupDir to be preserved")
	}
	if _, statErr := os.Stat(lifecycleTxPath(dataDir, noIdEmptyOp)); !os.IsNotExist(statErr) {
		t.Fatalf("expected empty-BackupDir identity-less reload WAL to be cleaned after preserving target, err=%v", statErr)
	}
	if _, statErr := os.Stat(filepath.Join(dataDir, "r18reinstprewal", "storage.json")); !os.IsNotExist(statErr) {
		t.Fatalf("expected pre-WAL data trash NOT to restore into already-reinstalled plugin, err=%v", statErr)
	}
	if _, statErr := os.Stat(filepath.Join(dataDir, ".quarantine", filepath.Base(reinstPreWalTrash), "plugin", "storage.json")); statErr != nil {
		t.Fatalf("expected pre-WAL data trash for already-reinstalled plugin to be quarantined, err=%v", statErr)
	}
	if _, statErr := os.Stat(filepath.Join(reopened.installedDir, ".quarantine", filepath.Base(unregPkgTrash), "plugin", "plugin.json")); statErr != nil {
		t.Fatalf("expected unregistered legacy plugin package backup to be quarantined rather than deleted, err=%v", statErr)
	}
	if _, statErr := os.Stat(filepath.Join(dataDir, ".quarantine", filepath.Base(unregDataTrash), "plugin", "storage.json")); statErr != nil {
		t.Fatalf("expected unregistered legacy plugin data backup to be quarantined rather than deleted, err=%v", statErr)
	}
	if !crashAlive {
		t.Fatal("expected pre-WAL registered mid-uninstall crash to restore package")
	}
	rawCrash, err := os.ReadFile(crashDataFile)
	if err != nil || string(rawCrash) != `{"crashRecover":true}` {
		t.Fatalf("expected pre-WAL registered mid-uninstall crash to restore correlated data, raw=%q err=%v", string(rawCrash), err)
	}

	freshUnregSrc := makeStorageSrc("r18unreglegacy", "1.0.0")
	installFreshUnreg, _ := json.Marshal(map[string]any{"sourceDir": freshUnregSrc, "approveCapabilities": true})
	if resp := reopened.dispatch(t.Context(), request{Method: "plugins.install", Params: installFreshUnreg}); resp.Error != nil {
		t.Fatalf("install fresh r18unreglegacy failed: %+v", resp.Error)
	}
	if _, statErr := os.Stat(filepath.Join(dataDir, "r18unreglegacy", "storage.json")); !os.IsNotExist(statErr) {
		t.Fatalf("expected quarantined unregistered legacy data NOT to resurrect on future install, err=%v", statErr)
	}
}

func TestRound19RecoveryEdgeCases(t *testing.T) {
	pluginsDir := t.TempDir()
	dataDir := t.TempDir()

	makeSrc := func(id, version string, caps []string) string {
		dir := t.TempDir()
		manifest, _ := json.Marshal(map[string]any{
			"api":          2,
			"id":           id,
			"name":         "Plugin " + id,
			"version":      version,
			"kind":         "functional",
			"description":  "Round 19 test plugin",
			"icon":         "puzzle",
			"worker":       "worker.js",
			"capabilities": caps,
			"contributes":  map[string]any{},
		})
		if err := os.WriteFile(filepath.Join(dir, "plugin.json"), manifest, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "worker.js"), []byte(`export const tools = {};`), 0o600); err != nil {
			t.Fatal(err)
		}
		return dir
	}

	h, err := newHost(pluginsDir, dataDir, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}

	schedFailSrc := makeSrc("r19schedfail", "1.0.0", []string{"storage", "schedule"})
	installSchedFail, _ := json.Marshal(map[string]any{"sourceDir": schedFailSrc, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installSchedFail}); resp.Error != nil {
		t.Fatalf("install r19schedfail failed: %+v", resp.Error)
	}
	schedFailDataDir := filepath.Join(dataDir, "r19schedfail")
	if err := os.MkdirAll(schedFailDataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(schedFailDataDir, "schedules.json"), []byte(`{"job1":{"id":"job1","at":"2099-01-01T00:00:00Z"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	schedDataRem, err := beginDirectoryRemove(schedFailDataDir, dataDir, "r19schedfail")
	if err != nil {
		t.Fatal(err)
	}
	if err := writeLifecycleTx(dataDir, lifecycleTx{
		OpID:          newOpID(),
		Kind:          "uninstall",
		PluginID:      "r19schedfail",
		DataDir:       schedDataRem.targetDir,
		DataBackupDir: schedDataRem.backupDir,
		DataTrash:     schedDataRem.trashParent,
	}); err != nil {
		t.Fatal(err)
	}
	h.mu.Lock()
	schedEntry := h.findFunctionalLocked("r19schedfail")
	h.mu.Unlock()
	schedEntry.schedule.mu.Lock()
	_ = schedEntry.schedule.loadLocked()
	schedEntry.schedule.mu.Unlock()

	regPath := filepath.Join(dataDir, "registry.json")
	savedRegRaw, err := os.ReadFile(regPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(regPath); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(regPath, 0o700); err != nil {
		t.Fatal(err)
	}
	reloadSchedParams, _ := json.Marshal(map[string]any{"pluginId": "r19schedfail"})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.reload", Params: reloadSchedParams}); resp.Error == nil {
		t.Fatal("expected reloadPlugin to fail when registry.json is blocked by a directory")
	}
	if err := os.RemoveAll(regPath); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(regPath, savedRegRaw, 0o600); err != nil {
		t.Fatal(err)
	}
	if resp := h.dispatch(t.Context(), request{Method: "plugins.reload", Params: reloadSchedParams}); resp.Error != nil {
		t.Fatalf("retry reload r19schedfail failed: %+v", resp.Error)
	}
	h.mu.Lock()
	schedAfterRetry := h.findFunctionalLocked("r19schedfail")
	h.mu.Unlock()
	schedAfterRetry.schedule.mu.Lock()
	_ = schedAfterRetry.schedule.loadLocked()
	_, hasRecoveredJob := schedAfterRetry.schedule.items["job1"]
	schedAfterRetry.schedule.mu.Unlock()
	if !hasRecoveredJob {
		t.Fatal("expected schedule cache invalidated across failed reload and retry to load recovered job1")
	}

	reloadBlkSrc := makeSrc("r19reloadblk", "1.0.0", []string{"storage"})
	installReloadBlk, _ := json.Marshal(map[string]any{"sourceDir": reloadBlkSrc, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installReloadBlk}); resp.Error != nil {
		t.Fatalf("install r19reloadblk failed: %+v", resp.Error)
	}
	reloadBlkDataDir := filepath.Join(dataDir, "r19reloadblk")
	if err := os.MkdirAll(reloadBlkDataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(reloadBlkDataDir, "storage.json"), []byte(`{"retain":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	reloadBlkDataRem, err := beginDirectoryRemove(reloadBlkDataDir, dataDir, "r19reloadblk")
	if err != nil {
		t.Fatal(err)
	}
	if err := writeLifecycleTx(dataDir, lifecycleTx{
		OpID:          newOpID(),
		Kind:          "uninstall",
		PluginID:      "r19reloadblk",
		DataDir:       reloadBlkDataRem.targetDir,
		DataBackupDir: reloadBlkDataRem.backupDir,
		DataTrash:     reloadBlkDataRem.trashParent,
	}); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(reloadBlkDataDir, []byte("blocker"), 0o600); err != nil {
		t.Fatal(err)
	}
	reloadBlkParams, _ := json.Marshal(map[string]any{"pluginId": "r19reloadblk"})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.reload", Params: reloadBlkParams}); resp.Error == nil {
		t.Fatal("expected reloadPlugin to fail when retained data backup cannot be restored")
	}
	if err := os.Remove(reloadBlkDataDir); err != nil {
		t.Fatal(err)
	}
	if resp := h.dispatch(t.Context(), request{Method: "plugins.reload", Params: reloadBlkParams}); resp.Error != nil {
		t.Fatalf("expected reloadPlugin to succeed after data blocker removed, err=%+v", resp.Error)
	}

	multiDataSrc := makeSrc("r19multidata", "1.0.0", []string{"storage"})
	installMultiData, _ := json.Marshal(map[string]any{"sourceDir": multiDataSrc, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installMultiData}); resp.Error != nil {
		t.Fatalf("install r19multidata failed: %+v", resp.Error)
	}
	if _, err := beginDirectoryRemove(filepath.Join(h.installedDir, "r19multidata"), h.installedDir, "r19multidata"); err != nil {
		t.Fatal(err)
	}
	staleDataTrash := filepath.Join(dataDir, ".uninstall-r19multidata.111")
	if err := os.MkdirAll(filepath.Join(staleDataTrash, "plugin"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(staleDataTrash, "plugin", "storage.json"), []byte(`{"deletedOld":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	genuineDataTrash := filepath.Join(dataDir, ".uninstall-r19multidata.222")
	if err := os.MkdirAll(filepath.Join(genuineDataTrash, "plugin"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(genuineDataTrash, "plugin", "storage.json"), []byte(`{"current":true}`), 0o600); err != nil {
		t.Fatal(err)
	}

	multiPkgSrc := makeSrc("r19multipkg", "2.0.0", []string{"storage"})
	installMultiPkg, _ := json.Marshal(map[string]any{"sourceDir": multiPkgSrc, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installMultiPkg}); resp.Error != nil {
		t.Fatalf("install r19multipkg failed: %+v", resp.Error)
	}
	if _, err := beginDirectoryRemove(filepath.Join(h.installedDir, "r19multipkg"), h.installedDir, "r19multipkg"); err != nil {
		t.Fatal(err)
	}
	staleReloadBak := filepath.Join(h.installedDir, ".backup-r19multipkg.111")
	staleReloadSrc := makeSrc("r19multipkg", "1.0.0", []string{"storage"})
	if err := os.Rename(staleReloadSrc, staleReloadBak); err != nil {
		t.Fatal(err)
	}
	multiPkgDataTrash := filepath.Join(dataDir, ".uninstall-r19multipkg.222")
	if err := os.MkdirAll(filepath.Join(multiPkgDataTrash, "plugin"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(multiPkgDataTrash, "plugin", "storage.json"), []byte(`{"v2":true}`), 0o600); err != nil {
		t.Fatal(err)
	}

	orphanPkg := filepath.Join(h.installedDir, ".uninstall-r19orphan9ae.1")
	if err := os.MkdirAll(filepath.Join(orphanPkg, "plugin"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(orphanPkg, "plugin", "plugin.json"), []byte(`{"id":"r19orphan9ae"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	orphanData := filepath.Join(dataDir, ".uninstall-r19orphan9ae.1")
	if err := os.MkdirAll(filepath.Join(orphanData, "plugin"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(orphanData, "plugin", "storage.json"), []byte(`{"onlyCopy":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	h.mu.Lock()
	h.registry.PendingCleanups = append(h.registry.PendingCleanups, orphanPkg, orphanData)
	if err := h.saveRegistryLocked(); err != nil {
		h.mu.Unlock()
		t.Fatal(err)
	}
	h.mu.Unlock()

	multiWalSrcV1 := makeSrc("r19multiwal", "1.0.0", []string{})
	installMultiWal, _ := json.Marshal(map[string]any{"sourceDir": multiWalSrcV1, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installMultiWal}); resp.Error != nil {
		t.Fatalf("install r19multiwal failed: %+v", resp.Error)
	}
	multiWalTarget := filepath.Join(h.installedDir, "r19multiwal")
	multiWalOldRem, err := beginDirectoryRemove(multiWalTarget, h.installedDir, "r19multiwal")
	if err != nil {
		t.Fatal(err)
	}
	multiWalSrcV2 := makeSrc("r19multiwal", "2.0.0", []string{})
	if err := os.Rename(multiWalSrcV2, multiWalTarget); err != nil {
		t.Fatal(err)
	}
	if _, err := writeStageIdentity(multiWalTarget); err != nil {
		t.Fatal(err)
	}
	v2FP, err := hashDir(multiWalTarget)
	if err != nil {
		t.Fatal(err)
	}
	v2ID, err := dirIdentity(multiWalTarget)
	if err != nil {
		t.Fatal(err)
	}
	if err := writeLifecycleTx(dataDir, lifecycleTx{
		OpID:        "0001-r19-uninstall",
		Kind:        "uninstall",
		PluginID:    "r19multiwal",
		TargetDir:   multiWalOldRem.targetDir,
		BackupDir:   multiWalOldRem.backupDir,
		BackupTrash: multiWalOldRem.trashParent,
	}); err != nil {
		t.Fatal(err)
	}
	if err := writeLifecycleTx(dataDir, lifecycleTx{
		OpID:              "9999-r19-reload",
		Kind:              "reload",
		PluginID:          "r19multiwal",
		TargetDir:         multiWalTarget,
		StagedFingerprint: v2FP,
		StagedIdentity:    v2ID,
	}); err != nil {
		t.Fatal(err)
	}

	var synthPkgTrash string
	canChmodTest := runtime.GOOS != "windows" && os.Geteuid() != 0
	if canChmodTest {
		synthSrc := makeSrc("r19synth", "1.0.0", []string{"storage"})
		installSynth, _ := json.Marshal(map[string]any{"sourceDir": synthSrc, "approveCapabilities": true})
		if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installSynth}); resp.Error != nil {
			t.Fatalf("install r19synth failed: %+v", resp.Error)
		}
		reloadSynthParams, _ := json.Marshal(map[string]any{"pluginId": "r19synth"})
		if resp := h.dispatch(t.Context(), request{Method: "plugins.reload", Params: reloadSynthParams}); resp.Error != nil {
			t.Fatalf("reload r19synth failed: %+v", resp.Error)
		}
		disableSynthParams, _ := json.Marshal(map[string]any{"pluginId": "r19synth", "enabled": false})
		if resp := h.dispatch(t.Context(), request{Method: "plugins.setEnabled", Params: disableSynthParams}); resp.Error != nil {
			t.Fatalf("disable r19synth failed: %+v", resp.Error)
		}
		synthDataDir := filepath.Join(dataDir, "r19synth")
		if err := os.MkdirAll(synthDataDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(synthDataDir, "storage.json"), []byte(`{"synth":true}`), 0o600); err != nil {
			t.Fatal(err)
		}
		synthPkgRem, err := beginDirectoryRemove(filepath.Join(h.installedDir, "r19synth"), h.installedDir, "r19synth")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := beginDirectoryRemove(synthDataDir, dataDir, "r19synth"); err != nil {
			t.Fatal(err)
		}
		synthPkgTrash = synthPkgRem.trashParent
		if err := os.Chmod(synthPkgTrash, 0o500); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = os.Chmod(synthPkgTrash, 0o700)
		})
	}

	h.close()

	reopened, err := newHost(pluginsDir, dataDir, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}

	reopened.mu.Lock()
	multiDataAlive := reopened.findFunctionalLocked("r19multidata") != nil
	multiPkgAlive := reopened.findFunctionalLocked("r19multipkg") != nil
	multiWalEntry := reopened.findFunctionalLocked("r19multiwal")
	multiWalVer := ""
	if multiWalEntry != nil {
		multiWalVer = multiWalEntry.manifest.Version
	}
	reopened.mu.Unlock()

	if !multiDataAlive {
		t.Fatal("expected r19multidata unambiguous package backup to restore")
	}
	if _, statErr := os.Stat(filepath.Join(dataDir, "r19multidata", "storage.json")); !os.IsNotExist(statErr) {
		t.Fatalf("expected ambiguous multiple data backups NOT to auto-restore deleted data, err=%v", statErr)
	}
	if _, statErr := os.Stat(filepath.Join(dataDir, ".quarantine", filepath.Base(staleDataTrash), "plugin", "storage.json")); statErr != nil {
		t.Fatalf("expected stale multi-data backup to be quarantined, err=%v", statErr)
	}
	if _, statErr := os.Stat(filepath.Join(dataDir, ".quarantine", filepath.Base(genuineDataTrash), "plugin", "storage.json")); statErr != nil {
		t.Fatalf("expected genuine multi-data backup to be quarantined rather than deleted, err=%v", statErr)
	}
	if multiPkgAlive {
		t.Fatal("expected stale reload backup NOT to preempt ambiguous uninstall package recovery")
	}
	if _, statErr := os.Stat(filepath.Join(reopened.installedDir, ".quarantine", filepath.Base(staleReloadBak), "plugin.json")); statErr != nil {
		t.Fatalf("expected stale reload backup to be quarantined, err=%v", statErr)
	}
	if _, statErr := os.Stat(filepath.Join(dataDir, ".quarantine", filepath.Base(multiPkgDataTrash), "plugin", "storage.json")); statErr != nil {
		t.Fatalf("expected ambiguous multi-pkg data backup to be quarantined, err=%v", statErr)
	}
	if _, statErr := os.Stat(filepath.Join(reopened.installedDir, ".quarantine", filepath.Base(orphanPkg), "plugin", "plugin.json")); statErr != nil {
		t.Fatalf("expected orphan 9ae869e PendingCleanups package backup to be quarantined rather than deleted, err=%v", statErr)
	}
	if _, statErr := os.Stat(filepath.Join(dataDir, ".quarantine", filepath.Base(orphanData), "plugin", "storage.json")); statErr != nil {
		t.Fatalf("expected orphan 9ae869e PendingCleanups data backup to be quarantined rather than deleted, err=%v", statErr)
	}
	if multiWalVer != "1.0.0" {
		t.Fatalf("expected multi-WAL single startup pass to remove staged v2 reload and restore v1 uninstall backup, got version=%q", multiWalVer)
	}

	if canChmodTest {
		rawSynthData, err := os.ReadFile(filepath.Join(dataDir, "r19synth", "storage.json"))
		if err != nil || string(rawSynthData) != `{"synth":true}` {
			t.Fatalf("expected synthesized WAL to restore r19synth data before deferred package move, raw=%q err=%v", string(rawSynthData), err)
		}
		synthPendingTxs, synthTxErr := findPendingPluginTxs(dataDir, "r19synth", "")
		if synthTxErr != nil {
			t.Fatalf("findPendingPluginTxs failed: %v", synthTxErr)
		}
		if len(synthPendingTxs) != 1 || synthPendingTxs[0].Kind != "uninstall" {
			t.Fatalf("expected synthesized uninstall WAL on disk while r19synth package move is blocked, got=%+v", synthPendingTxs)
		}
		synthWalPath := lifecycleTxPath(dataDir, synthPendingTxs[0].OpID)
		unrelatedSrc := makeSrc("r19unrelated", "1.0.0", []string{})
		installUnrelated, _ := json.Marshal(map[string]any{"sourceDir": unrelatedSrc, "approveCapabilities": true})
		if resp := reopened.dispatch(t.Context(), request{Method: "plugins.install", Params: installUnrelated}); resp.Error != nil {
			t.Fatalf("install r19unrelated failed: %+v", resp.Error)
		}
		savedRegAfterUnrelated, err := loadRegistry(dataDir)
		if err != nil {
			t.Fatal(err)
		}
		savedSynthRec, hasSavedSynth := savedRegAfterUnrelated.Plugins["r19synth"]
		if !hasSavedSynth || savedSynthRec.Revision != 2 || savedSynthRec.Enabled {
			t.Fatalf("expected deferred r19synth registry record (rev=2, enabled=false) preserved across unrelated install, got=%+v ok=%v", savedSynthRec, hasSavedSynth)
		}
		reopened.close()

		if err := os.Chmod(synthPkgTrash, 0o700); err != nil {
			t.Fatal(err)
		}
		reopened2, err := newHost(pluginsDir, dataDir, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		defer reopened2.close()
		reopened2.mu.Lock()
		synthEntry := reopened2.findFunctionalLocked("r19synth")
		reopened2.mu.Unlock()
		if synthEntry == nil {
			t.Fatal("expected deferred r19synth to complete recovery on next restart")
		}
		if synthEntry.revision != 2 || synthEntry.enabled {
			t.Fatalf("expected restored r19synth to retain persisted revision=2 and enabled=false, got rev=%d enabled=%v", synthEntry.revision, synthEntry.enabled)
		}
		if _, statErr := os.Stat(synthWalPath); !os.IsNotExist(statErr) {
			t.Fatalf("expected synthesized WAL file removed from disk after recovery completed, err=%v", statErr)
		}
		rawSynthAfter, err := os.ReadFile(filepath.Join(dataDir, "r19synth", "storage.json"))
		if err != nil || string(rawSynthAfter) != `{"synth":true}` {
			t.Fatalf("expected r19synth data to remain intact after deferred recovery, raw=%q err=%v", string(rawSynthAfter), err)
		}
		return
	}
	reopened.close()
}

func TestRound20CrashQuarantineStorageCacheAndMultiReload(t *testing.T) {
	pluginsDir := t.TempDir()
	dataDir := t.TempDir()

	makeSrc := func(id, version string, caps []string) string {
		dir := t.TempDir()
		manifest, _ := json.Marshal(map[string]any{
			"api":          2,
			"id":           id,
			"name":         "Plugin " + id,
			"version":      version,
			"kind":         "functional",
			"description":  "Round 20 test plugin",
			"icon":         "puzzle",
			"worker":       "worker.js",
			"capabilities": caps,
			"contributes":  map[string]any{},
		})
		if err := os.WriteFile(filepath.Join(dir, "plugin.json"), manifest, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "worker.js"), []byte(`export const tools = {};`), 0o600); err != nil {
			t.Fatal(err)
		}
		return dir
	}

	h, err := newHost(pluginsDir, dataDir, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}

	storeSrc := makeSrc("r20storecache", "1.0.0", []string{"storage"})
	installStore, _ := json.Marshal(map[string]any{"sourceDir": storeSrc, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installStore}); resp.Error != nil {
		t.Fatalf("install r20storecache failed: %+v", resp.Error)
	}
	storeDataDir := filepath.Join(dataDir, "r20storecache")
	if err := os.MkdirAll(storeDataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(storeDataDir, "storage.json"), []byte(`{"k1":"recovered"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	storeDataRem, err := beginDirectoryRemove(storeDataDir, dataDir, "r20storecache")
	if err != nil {
		t.Fatal(err)
	}
	if err := writeLifecycleTx(dataDir, lifecycleTx{
		OpID:          newOpID(),
		Kind:          "uninstall",
		PluginID:      "r20storecache",
		DataDir:       storeDataRem.targetDir,
		DataBackupDir: storeDataRem.backupDir,
		DataTrash:     storeDataRem.trashParent,
	}); err != nil {
		t.Fatal(err)
	}
	h.mu.Lock()
	storeEntry := h.findFunctionalLocked("r20storecache")
	h.mu.Unlock()
	if _, perr := storeEntry.storage.call("get", []byte(`["k1"]`)); perr != nil {
		t.Fatalf("priming storage cache failed: %+v", perr)
	}
	regPath := filepath.Join(dataDir, "registry.json")
	savedRegRaw, err := os.ReadFile(regPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(regPath); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(regPath, 0o700); err != nil {
		t.Fatal(err)
	}
	reloadStoreParams, _ := json.Marshal(map[string]any{"pluginId": "r20storecache"})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.reload", Params: reloadStoreParams}); resp.Error == nil {
		t.Fatal("expected reload r20storecache to fail when registry.json is blocked")
	}
	if err := os.RemoveAll(regPath); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(regPath, savedRegRaw, 0o600); err != nil {
		t.Fatal(err)
	}
	if resp := h.dispatch(t.Context(), request{Method: "plugins.reload", Params: reloadStoreParams}); resp.Error != nil {
		t.Fatalf("retry reload r20storecache failed: %+v", resp.Error)
	}
	if _, perr := storeEntry.storage.call("set", []byte(`["k2","fresh"]`)); perr != nil {
		t.Fatalf("storage set k2 failed: %+v", perr)
	}
	rawStoreAfter, err := os.ReadFile(filepath.Join(storeDataDir, "storage.json"))
	if err != nil {
		t.Fatal(err)
	}
	var storeObj map[string]string
	if err := json.Unmarshal(rawStoreAfter, &storeObj); err != nil {
		t.Fatal(err)
	}
	if storeObj["k1"] != "recovered" || storeObj["k2"] != "fresh" {
		t.Fatalf("expected invalidated storage cache to preserve recovered k1 alongside new k2, got=%+v", storeObj)
	}

	canChmod := runtime.GOOS != "windows" && os.Geteuid() != 0
	strandSrc := makeSrc("r20strand", "1.0.0", []string{"storage"})
	installStrand, _ := json.Marshal(map[string]any{"sourceDir": strandSrc, "approveCapabilities": true})
	if resp := h.dispatch(t.Context(), request{Method: "plugins.install", Params: installStrand}); resp.Error != nil {
		t.Fatalf("install r20strand failed: %+v", resp.Error)
	}
	strandDataDir := filepath.Join(dataDir, "r20strand")
	if err := os.MkdirAll(strandDataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(strandDataDir, "storage.json"), []byte(`{"stranded":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	strandDataRem, err := beginDirectoryRemove(strandDataDir, dataDir, "r20strand")
	if err != nil {
		t.Fatal(err)
	}
	if canChmod {
		if err := os.Chmod(strandDataRem.trashParent, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = os.Chmod(strandDataRem.trashParent, 0o700)
		})
	} else {
		if err := os.WriteFile(strandDataDir, []byte("blocker"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	strandOp := newOpID()
	if err := writeLifecycleTx(dataDir, lifecycleTx{
		OpID:          strandOp,
		Kind:          "uninstall",
		PluginID:      "r20strand",
		DataDir:       strandDataRem.targetDir,
		DataBackupDir: strandDataRem.backupDir,
		DataTrash:     strandDataRem.trashParent,
	}); err != nil {
		t.Fatal(err)
	}

	h.mu.Lock()
	h.registry.SupersededPackageOps = append(h.registry.SupersededPackageOps, strandOp)
	if err := h.saveRegistryLocked(); err != nil {
		h.mu.Unlock()
		t.Fatal(err)
	}
	h.mu.Unlock()
	h.close()

	reopened, err := newHost(pluginsDir, dataDir, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.close()

	reopened.mu.Lock()
	strandLoaded := reopened.findFunctionalLocked("r20strand") != nil
	reopened.mu.Unlock()
	if strandLoaded {
		t.Fatal("expected pkgSuperseded plugin with inaccessible/stranded DataTrash NOT to load")
	}

	if canChmod {
		pqPlugins := t.TempDir()
		pqData := t.TempDir()
		pqh, err := newHost(pqPlugins, pqData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		pqSrc := makeSrc("r20pendq", "1.0.0", []string{"storage"})
		installPQ, _ := json.Marshal(map[string]any{"sourceDir": pqSrc, "approveCapabilities": true})
		if resp := pqh.dispatch(t.Context(), request{Method: "plugins.install", Params: installPQ}); resp.Error != nil {
			t.Fatalf("install r20pendq failed: %+v", resp.Error)
		}
		pqRem, err := beginDirectoryRemove(filepath.Join(pqh.installedDir, "r20pendq"), pqh.installedDir, "r20pendq")
		if err != nil {
			t.Fatal(err)
		}
		pqBak := filepath.Join(pqh.installedDir, ".backup-r20pendq.older")
		pqBakSrc := makeSrc("r20pendq", "0.9.0", []string{"storage"})
		if err := os.Rename(pqBakSrc, pqBak); err != nil {
			t.Fatal(err)
		}
		pqDataTrash := filepath.Join(pqData, ".uninstall-r20pendq.222")
		if err := os.MkdirAll(filepath.Join(pqDataTrash, "plugin"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(pqDataTrash, "plugin", "storage.json"), []byte(`{"deleted":true}`), 0o600); err != nil {
			t.Fatal(err)
		}
		pqInstalledDir := pqh.installedDir
		pqInstalledQuarantine := filepath.Join(pqInstalledDir, ".quarantine")
		if err := os.MkdirAll(pqInstalledQuarantine, 0o700); err != nil {
			t.Fatal(err)
		}
		pqh.close()

		if err := os.Chmod(pqInstalledQuarantine, 0o500); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = os.Chmod(pqInstalledQuarantine, 0o700)
		})
		pqh2, err := newHost(pqPlugins, pqData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		pqh2.close()

		pqReg, err := loadRegistry(pqData)
		if err != nil {
			t.Fatal(err)
		}
		if !slices.Contains(pqReg.PendingQuarantines, pqBak) || !slices.Contains(pqReg.PendingQuarantines, pqRem.trashParent) {
			t.Fatalf("expected production quarantineBatch to persist ambiguous paths in PendingQuarantines, got=%+v", pqReg.PendingQuarantines)
		}
		if err := os.Chmod(pqInstalledQuarantine, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.RemoveAll(pqBak); err != nil {
			t.Fatal(err)
		}
		pqh3, err := newHost(pqPlugins, pqData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		defer pqh3.close()
		pqh3.mu.Lock()
		pqRestoredAfterCrash := pqh3.findFunctionalLocked("r20pendq") != nil
		pqh3.mu.Unlock()
		if pqRestoredAfterCrash {
			t.Fatal("expected remaining ambiguous backup recorded in PendingQuarantines NOT to auto-restore after partial quarantine crash")
		}
		if _, statErr := os.Stat(filepath.Join(pqInstalledQuarantine, filepath.Base(pqRem.trashParent), "plugin", "plugin.json")); statErr != nil {
			t.Fatalf("expected remaining ambiguous backup to be quarantined on restart, err=%v", statErr)
		}

		chainPlugins := t.TempDir()
		chainData := t.TempDir()
		ch, err := newHost(chainPlugins, chainData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		chainTarget := filepath.Join(ch.installedDir, "r20chain")
		chainV1Src := makeSrc("r20chain", "1.0.0", []string{})
		installChain, _ := json.Marshal(map[string]any{"sourceDir": chainV1Src, "approveCapabilities": true})
		if resp := ch.dispatch(t.Context(), request{Method: "plugins.install", Params: installChain}); resp.Error != nil {
			t.Fatalf("install r20chain failed: %+v", resp.Error)
		}
		chainBak1 := filepath.Join(ch.installedDir, ".backup-r20chain.v1")
		if err := os.Rename(chainTarget, chainBak1); err != nil {
			t.Fatal(err)
		}
		chainV2Src := makeSrc("r20chain", "2.0.0", []string{})
		chainBak2 := filepath.Join(ch.installedDir, ".backup-r20chain.v2")
		if err := os.Rename(chainV2Src, chainBak2); err != nil {
			t.Fatal(err)
		}
		if _, err := writeStageIdentity(chainBak2); err != nil {
			t.Fatal(err)
		}
		v2FP, err := hashDir(chainBak2)
		if err != nil {
			t.Fatal(err)
		}
		v2ID, err := dirIdentity(chainBak2)
		if err != nil {
			t.Fatal(err)
		}
		chainV3Src := makeSrc("r20chain", "3.0.0", []string{})
		if err := os.Rename(chainV3Src, chainTarget); err != nil {
			t.Fatal(err)
		}
		if _, err := writeStageIdentity(chainTarget); err != nil {
			t.Fatal(err)
		}
		v3FP, err := hashDir(chainTarget)
		if err != nil {
			t.Fatal(err)
		}
		v3ID, err := dirIdentity(chainTarget)
		if err != nil {
			t.Fatal(err)
		}
		if err := writeLifecycleTx(chainData, lifecycleTx{
			OpID:              "0001-r20-reload1",
			Kind:              "reload",
			PluginID:          "r20chain",
			TargetDir:         chainTarget,
			StagedFingerprint: v2FP,
			StagedIdentity:    v2ID,
			BackupDir:         chainBak1,
		}); err != nil {
			t.Fatal(err)
		}
		if err := writeLifecycleTx(chainData, lifecycleTx{
			OpID:              "9999-r20-reload2",
			Kind:              "reload",
			PluginID:          "r20chain",
			TargetDir:         chainTarget,
			StagedFingerprint: v3FP,
			StagedIdentity:    v3ID,
			BackupDir:         chainBak2,
		}); err != nil {
			t.Fatal(err)
		}
		ch.close()

		if err := os.Chmod(chainData, 0o500); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = os.Chmod(chainData, 0o700)
		})
		ch2, err := newHost(chainPlugins, chainData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		defer ch2.close()
		ch2.mu.Lock()
		chainEntry := ch2.findFunctionalLocked("r20chain")
		chainVer := ""
		if chainEntry != nil {
			chainVer = chainEntry.manifest.Version
		}
		ch2.mu.Unlock()
		if chainVer != "1.0.0" {
			t.Fatalf("expected chained two-reload rollback to restore original v1.0.0 even when WAL unlink is blocked, got=%q", chainVer)
		}
		if _, statErr := os.Stat(lifecycleTxPath(chainData, "9999-r20-reload2")); statErr != nil {
			t.Fatalf("expected newer reload WAL to remain on disk while dataDir is read-only, err=%v", statErr)
		}

		unreadablePlugins := t.TempDir()
		unreadableData := t.TempDir()
		uh, err := newHost(unreadablePlugins, unreadableData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		uSrc := makeSrc("r20unreadable", "1.0.0", []string{"storage"})
		uInstall, _ := json.Marshal(map[string]any{"sourceDir": uSrc, "approveCapabilities": true})
		if resp := uh.dispatch(t.Context(), request{Method: "plugins.install", Params: uInstall}); resp.Error != nil {
			t.Fatalf("install r20unreadable failed: %+v", resp.Error)
		}
		uDataDir := filepath.Join(unreadableData, "r20unreadable")
		if err := os.MkdirAll(uDataDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(uDataDir, "storage.json"), []byte(`{"keep":true}`), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := beginDirectoryRemove(filepath.Join(uh.installedDir, "r20unreadable"), uh.installedDir, "r20unreadable"); err != nil {
			t.Fatal(err)
		}
		uDataRem, err := beginDirectoryRemove(uDataDir, unreadableData, "r20unreadable")
		if err != nil {
			t.Fatal(err)
		}
		uInstalledDir := uh.installedDir
		uh.close()

		if err := os.Chmod(uInstalledDir, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = os.Chmod(uInstalledDir, 0o700)
		})
		uh2, err := newHost(unreadablePlugins, unreadableData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		if _, statErr := os.Stat(filepath.Join(uDataRem.backupDir, "storage.json")); statErr != nil {
			t.Fatalf("expected data backup NOT to be quarantined while installedDir is unreadable, err=%v", statErr)
		}
		uh2.mu.Lock()
		if err := uh2.saveRegistryLocked(); err != nil {
			uh2.mu.Unlock()
			t.Fatal(err)
		}
		uh2.mu.Unlock()
		uh2.close()

		if err := os.Chmod(uInstalledDir, 0o700); err != nil {
			t.Fatal(err)
		}
		uh3, err := newHost(unreadablePlugins, unreadableData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		defer uh3.close()
		uh3.mu.Lock()
		uRecovered := uh3.findFunctionalLocked("r20unreadable") != nil
		uh3.mu.Unlock()
		if !uRecovered {
			t.Fatal("expected r20unreadable to recover once installedDir permissions are restored")
		}
		rawU, err := os.ReadFile(filepath.Join(uDataDir, "storage.json"))
		if err != nil || string(rawU) != `{"keep":true}` {
			t.Fatalf("expected r20unreadable data to recover intact once installedDir is readable, raw=%q err=%v", string(rawU), err)
		}

		walScanPlugins := t.TempDir()
		walScanData := t.TempDir()
		wh, err := newHost(walScanPlugins, walScanData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		wSrcV1 := makeSrc("r22walscan", "1.0.0", []string{})
		wInstall, _ := json.Marshal(map[string]any{"sourceDir": wSrcV1, "approveCapabilities": true})
		if resp := wh.dispatch(t.Context(), request{Method: "plugins.install", Params: wInstall}); resp.Error != nil {
			t.Fatalf("install r22walscan failed: %+v", resp.Error)
		}
		wTarget := filepath.Join(wh.installedDir, "r22walscan")
		wBak := filepath.Join(wh.installedDir, ".backup-r22walscan.v1")
		if err := os.Rename(wTarget, wBak); err != nil {
			t.Fatal(err)
		}
		wSrcV2 := makeSrc("r22walscan", "2.0.0", []string{})
		if err := os.Rename(wSrcV2, wTarget); err != nil {
			t.Fatal(err)
		}
		if _, err := writeStageIdentity(wTarget); err != nil {
			t.Fatal(err)
		}
		wV2FP, err := hashDir(wTarget)
		if err != nil {
			t.Fatal(err)
		}
		wV2ID, err := dirIdentity(wTarget)
		if err != nil {
			t.Fatal(err)
		}
		if err := writeLifecycleTx(walScanData, lifecycleTx{
			OpID:              newOpID(),
			Kind:              "reload",
			PluginID:          "r22walscan",
			TargetDir:         wTarget,
			StagedFingerprint: wV2FP,
			StagedIdentity:    wV2ID,
			BackupDir:         wBak,
		}); err != nil {
			t.Fatal(err)
		}
		wh.close()

		if err := os.Chmod(walScanData, 0o300); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = os.Chmod(walScanData, 0o700)
		})
		wh2, err := newHost(walScanPlugins, walScanData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		wh2.mu.Lock()
		wLoadedWhileUnreadable := wh2.findFunctionalLocked("r22walscan") != nil
		wh2.mu.Unlock()
		if wLoadedWhileUnreadable {
			wh2.close()
			t.Fatal("expected local plugin NOT to load when dataDir WAL scan fails")
		}
		wh2.close()

		if err := os.Chmod(walScanData, 0o700); err != nil {
			t.Fatal(err)
		}
		wh3, err := newHost(walScanPlugins, walScanData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		defer wh3.close()
		wh3.mu.Lock()
		wRecovered := wh3.findFunctionalLocked("r22walscan")
		wVer := ""
		if wRecovered != nil {
			wVer = wRecovered.manifest.Version
		}
		wh3.mu.Unlock()
		if wVer != "1.0.0" {
			t.Fatalf("expected r22walscan to roll back to v1.0.0 once dataDir is readable, got=%q", wVer)
		}

		qSyncParent := t.TempDir()
		qSyncDir := filepath.Join(qSyncParent, ".quarantine")
		if err := os.MkdirAll(qSyncDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(qSyncDir, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = os.Chmod(qSyncDir, 0o700)
		})
		if quarantineLegacyEntry(qSyncParent, ".uninstall-gone.1") {
			t.Fatal("expected quarantineLegacyEntry to return false when .quarantine sync fails even if source is missing")
		}
		if err := os.Chmod(qSyncDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(qSyncParent, 0o300); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = os.Chmod(qSyncParent, 0o700)
		})
		if quarantineLegacyEntry(qSyncParent, ".uninstall-gone.1") {
			t.Fatal("expected quarantineLegacyEntry to return false when parentDir sync fails even if source is missing")
		}
		if err := os.Chmod(qSyncParent, 0o700); err != nil {
			t.Fatal(err)
		}
		if !quarantineLegacyEntry(qSyncParent, ".uninstall-gone.1") {
			t.Fatal("expected quarantineLegacyEntry to succeed once both .quarantine and parentDir syncs succeed")
		}

		oneWalPlugins := t.TempDir()
		oneWalData := t.TempDir()
		owh, err := newHost(oneWalPlugins, oneWalData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		owSrcV1 := makeSrc("r23onewal", "1.0.0", []string{})
		owInstall, _ := json.Marshal(map[string]any{"sourceDir": owSrcV1, "approveCapabilities": true})
		if resp := owh.dispatch(t.Context(), request{Method: "plugins.install", Params: owInstall}); resp.Error != nil {
			t.Fatalf("install r23onewal failed: %+v", resp.Error)
		}
		owTarget := filepath.Join(owh.installedDir, "r23onewal")
		owBak := filepath.Join(owh.installedDir, ".backup-r23onewal.v1")
		if err := os.Rename(owTarget, owBak); err != nil {
			t.Fatal(err)
		}
		owSrcV2 := makeSrc("r23onewal", "2.0.0", []string{})
		if err := os.Rename(owSrcV2, owTarget); err != nil {
			t.Fatal(err)
		}
		if _, err := writeStageIdentity(owTarget); err != nil {
			t.Fatal(err)
		}
		owV2FP, err := hashDir(owTarget)
		if err != nil {
			t.Fatal(err)
		}
		owV2ID, err := dirIdentity(owTarget)
		if err != nil {
			t.Fatal(err)
		}
		owOp := newOpID()
		if err := writeLifecycleTx(oneWalData, lifecycleTx{
			OpID:              owOp,
			Kind:              "reload",
			PluginID:          "r23onewal",
			TargetDir:         owTarget,
			StagedFingerprint: owV2FP,
			StagedIdentity:    owV2ID,
			BackupDir:         owBak,
		}); err != nil {
			t.Fatal(err)
		}
		owh.close()

		owWalPath := lifecycleTxPath(oneWalData, owOp)
		if err := os.Chmod(owWalPath, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = os.Chmod(owWalPath, 0o600)
		})
		owh2, err := newHost(oneWalPlugins, oneWalData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		owh2.mu.Lock()
		owLoadedWhileWalBlocked := owh2.findFunctionalLocked("r23onewal") != nil
		owh2.mu.Unlock()
		if owLoadedWhileWalBlocked {
			owh2.close()
			t.Fatal("expected uncommitted reload NOT to load when its WAL file is unreadable")
		}
		if _, statErr := os.Stat(owBak); statErr != nil {
			owh2.close()
			t.Fatalf("expected old backup NOT to be quarantined while WAL file is unreadable, err=%v", statErr)
		}
		owh2.close()

		if err := os.Chmod(owWalPath, 0o600); err != nil {
			t.Fatal(err)
		}
		owh3, err := newHost(oneWalPlugins, oneWalData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		defer owh3.close()
		owh3.mu.Lock()
		owRecovered := owh3.findFunctionalLocked("r23onewal")
		owVer := ""
		if owRecovered != nil {
			owVer = owRecovered.manifest.Version
		}
		owh3.mu.Unlock()
		if owVer != "1.0.0" {
			t.Fatalf("expected r23onewal to roll back to v1.0.0 once WAL file is readable, got=%q", owVer)
		}

		stRoot := t.TempDir()
		stSub := filepath.Join(stRoot, "nested")
		if err := os.MkdirAll(stSub, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(stSub, 0o300); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = os.Chmod(stSub, 0o700)
		})
		if err := syncDirTree(stRoot); err == nil {
			t.Fatal("expected syncDirTree to fail when nested subdirectory is unreadable")
		}
		if err := os.Chmod(stSub, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := syncDirTree(stRoot); err != nil {
			t.Fatalf("expected syncDirTree to succeed when subdirectories are readable, err=%v", err)
		}

		reinstPlugins := t.TempDir()
		reinstData := t.TempDir()
		rih, err := newHost(reinstPlugins, reinstData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		riSrcV1 := makeSrc("r24reinstwal", "1.0.0", []string{"storage"})
		riInstall, _ := json.Marshal(map[string]any{"sourceDir": riSrcV1, "approveCapabilities": true})
		if resp := rih.dispatch(t.Context(), request{Method: "plugins.install", Params: riInstall}); resp.Error != nil {
			t.Fatalf("install r24reinstwal failed: %+v", resp.Error)
		}
		riDataDir := filepath.Join(reinstData, "r24reinstwal")
		if err := os.MkdirAll(riDataDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(riDataDir, "storage.json"), []byte(`{"orig":1}`), 0o600); err != nil {
			t.Fatal(err)
		}
		riTarget := filepath.Join(rih.installedDir, "r24reinstwal")
		riPkgTrash := filepath.Join(rih.installedDir, ".uninstall-r24reinstwal.t1")
		riPkgBak := filepath.Join(riPkgTrash, "plugin")
		if err := os.MkdirAll(riPkgTrash, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(riTarget, riPkgBak); err != nil {
			t.Fatal(err)
		}
		riDataTrash := filepath.Join(reinstData, ".uninstall-r24reinstwal.d1")
		riDataBak := filepath.Join(riDataTrash, "plugin")
		if err := os.MkdirAll(riDataTrash, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(riDataDir, riDataBak); err != nil {
			t.Fatal(err)
		}
		riOp := newOpID()
		if err := writeLifecycleTx(reinstData, lifecycleTx{
			OpID:          riOp,
			Kind:          "uninstall",
			PluginID:      "r24reinstwal",
			TargetDir:     riTarget,
			BackupDir:     riPkgBak,
			BackupTrash:   riPkgTrash,
			DataDir:       riDataDir,
			DataBackupDir: riDataBak,
			DataTrash:     riDataTrash,
		}); err != nil {
			t.Fatal(err)
		}
		rih.close()

		riWalPath := lifecycleTxPath(reinstData, riOp)
		if err := os.Chmod(riWalPath, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = os.Chmod(riWalPath, 0o600)
		})
		rih2, err := newHost(reinstPlugins, reinstData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		riSrcV2 := makeSrc("r24reinstwal", "2.0.0", []string{"storage"})
		riReinstall, _ := json.Marshal(map[string]any{"sourceDir": riSrcV2, "approveCapabilities": true})
		riResp := rih2.dispatch(t.Context(), request{Method: "plugins.install", Params: riReinstall})
		if riResp.Error == nil || riResp.Error.Details["reason"] != "install_tx_failed" {
			rih2.close()
			t.Fatalf("expected plugins.install to fail with install_tx_failed while uninstall WAL is unreadable, got=%+v", riResp.Error)
		}
		rih2.close()

		if err := os.Chmod(riWalPath, 0o600); err != nil {
			t.Fatal(err)
		}
		rih3, err := newHost(reinstPlugins, reinstData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		defer rih3.close()
		rih3.mu.Lock()
		riRecovered := rih3.findFunctionalLocked("r24reinstwal")
		riVer := ""
		if riRecovered != nil {
			riVer = riRecovered.manifest.Version
		}
		rih3.mu.Unlock()
		if riVer != "1.0.0" {
			t.Fatalf("expected r24reinstwal to recover v1.0.0 once WAL is readable, got=%q", riVer)
		}
		riStorageRaw, err := os.ReadFile(filepath.Join(riDataDir, "storage.json"))
		if err != nil || string(riStorageRaw) != `{"orig":1}` {
			t.Fatalf("expected r24reinstwal original storage restored intact, raw=%q err=%v", string(riStorageRaw), err)
		}

		mpPlugins := t.TempDir()
		mpData := t.TempDir()
		mph, err := newHost(mpPlugins, mpData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		defer mph.close()
		mpSrc := makeSrc("r24missingpkg", "1.0.0", []string{"storage"})
		mpInstall, _ := json.Marshal(map[string]any{"sourceDir": mpSrc, "approveCapabilities": true})
		if resp := mph.dispatch(t.Context(), request{Method: "plugins.install", Params: mpInstall}); resp.Error != nil {
			t.Fatalf("install r24missingpkg failed: %+v", resp.Error)
		}
		mpDataDir := filepath.Join(mpData, "r24missingpkg")
		if err := os.MkdirAll(mpDataDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(mpDataDir, "storage.json"), []byte(`{"keep":true}`), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.RemoveAll(filepath.Join(mph.installedDir, "r24missingpkg")); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(mph.installedDir, 0o300); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = os.Chmod(mph.installedDir, 0o700)
		})
		mpUninstall, _ := json.Marshal(map[string]any{"pluginId": "r24missingpkg", "deleteData": true})
		mpResp := mph.dispatch(t.Context(), request{Method: "plugins.uninstall", Params: mpUninstall})
		if mpResp.Error == nil || mpResp.Error.Details["reason"] != "uninstall_remove_failed" {
			t.Fatalf("expected uninstall with missing package dir and 0o300 installedDir to fail pre-commit with uninstall_remove_failed, got=%+v", mpResp.Error)
		}
		if err := os.Chmod(mph.installedDir, 0o700); err != nil {
			t.Fatal(err)
		}
		mpReg, err := loadRegistry(mpData)
		if err != nil {
			t.Fatal(err)
		}
		if _, ok := mpReg.Plugins["r24missingpkg"]; !ok {
			t.Fatal("expected r24missingpkg to remain in registry.json when pre-commit installedDir sync fails")
		}
		mpRaw, err := os.ReadFile(filepath.Join(mpDataDir, "storage.json"))
		if err != nil || string(mpRaw) != `{"keep":true}` {
			t.Fatalf("expected r24missingpkg data rolled back intact when pre-commit installedDir sync fails, raw=%q err=%v", string(mpRaw), err)
		}

		fbPlugins := t.TempDir()
		fbData := t.TempDir()
		var fbMu sync.Mutex
		var fbEvents [][]pluginSnapshot
		fbh, err := newHostWithOptions(fbPlugins, fbData, "", "UTC", hostOptions{
			onEvent: func(event string, payload any) {
				if event != "server.snapshotChanged" {
					return
				}
				m, ok := payload.(map[string]any)
				if !ok {
					return
				}
				list, ok := m["plugins"].([]pluginSnapshot)
				if !ok {
					return
				}
				fbMu.Lock()
				fbEvents = append(fbEvents, slices.Clone(list))
				fbMu.Unlock()
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		defer fbh.close()
		fbSrc := makeSrc("r24foldersync", "1.0.0", []string{"storage", "fs.folder"})
		fbInstall, _ := json.Marshal(map[string]any{"sourceDir": fbSrc, "approveCapabilities": false})
		if resp := fbh.dispatch(t.Context(), request{Method: "plugins.install", Params: fbInstall}); resp.Error != nil {
			t.Fatalf("install r24foldersync failed: %+v", resp.Error)
		}
		fbMu.Lock()
		fbEvents = nil
		fbMu.Unlock()
		if err := os.Chmod(fbData, 0o300); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = os.Chmod(fbData, 0o700)
		})
		fbEnable, _ := json.Marshal(map[string]any{"pluginId": "r24foldersync", "enabled": true, "approveCapabilities": true})
		fbResp := fbh.dispatch(t.Context(), request{Method: "plugins.setEnabled", Params: fbEnable})
		if fbResp.Error == nil || fbResp.Error.Details["reason"] != "registry_sync_failed" {
			t.Fatalf("expected setEnabled unbound fs.folder branch with 0o300 dataDir to return registry_sync_failed, got=%+v", fbResp.Error)
		}
		if err := os.Chmod(fbData, 0o700); err != nil {
			t.Fatal(err)
		}
		fbMu.Lock()
		fbEventCount := len(fbEvents)
		var fbGranted []string
		if fbEventCount > 0 {
			for _, item := range fbEvents[fbEventCount-1] {
				if item.PluginID == "r24foldersync" {
					fbGranted = slices.Clone(item.GrantedCapabilities)
				}
			}
		}
		fbMu.Unlock()
		if fbEventCount == 0 || !slices.Contains(fbGranted, "storage") {
			t.Fatalf("expected setEnabled unbound fs.folder branch to emit server.snapshotChanged with committed storage grant, events=%d granted=%v", fbEventCount, fbGranted)
		}

		pwPlugins := t.TempDir()
		pwData := t.TempDir()
		pwh, err := newHost(pwPlugins, pwData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		pwSrcV1 := makeSrc("r25walprewal", "1.0.0", []string{"storage"})
		pwInstall, _ := json.Marshal(map[string]any{"sourceDir": pwSrcV1, "approveCapabilities": true})
		if resp := pwh.dispatch(t.Context(), request{Method: "plugins.install", Params: pwInstall}); resp.Error != nil {
			t.Fatalf("install r25walprewal failed: %+v", resp.Error)
		}
		pwDataDir := filepath.Join(pwData, "r25walprewal")
		if err := os.MkdirAll(pwDataDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(pwDataDir, "storage.json"), []byte(`{"legacy":1}`), 0o600); err != nil {
			t.Fatal(err)
		}
		pwTarget := filepath.Join(pwh.installedDir, "r25walprewal")
		pwPkgTrash := filepath.Join(pwh.installedDir, ".uninstall-r25walprewal.p1")
		pwPkgBak := filepath.Join(pwPkgTrash, "plugin")
		if err := os.MkdirAll(pwPkgTrash, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(pwTarget, pwPkgBak); err != nil {
			t.Fatal(err)
		}
		pwDataTrash := filepath.Join(pwData, ".uninstall-r25walprewal.d1")
		pwDataBak := filepath.Join(pwDataTrash, "plugin")
		if err := os.MkdirAll(pwDataTrash, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(pwDataDir, pwDataBak); err != nil {
			t.Fatal(err)
		}
		pwOtherOp := newOpID()
		if err := writeLifecycleTx(pwData, lifecycleTx{
			OpID:     pwOtherOp,
			Kind:     "install",
			PluginID: "r25other",
		}); err != nil {
			t.Fatal(err)
		}
		pwh.close()

		pwOtherWal := lifecycleTxPath(pwData, pwOtherOp)
		if err := os.Chmod(pwOtherWal, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = os.Chmod(pwOtherWal, 0o600)
		})
		pwh2, err := newHost(pwPlugins, pwData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(pwOtherWal, 0o600); err != nil {
			pwh2.close()
			t.Fatal(err)
		}
		pwSrcV2 := makeSrc("r25walprewal", "2.0.0", []string{"storage"})
		pwReinstall, _ := json.Marshal(map[string]any{"sourceDir": pwSrcV2, "approveCapabilities": true})
		pwResp := pwh2.dispatch(t.Context(), request{Method: "plugins.install", Params: pwReinstall})
		if pwResp.Error == nil || pwResp.Error.Details["reason"] != "install_recovery_pending" {
			pwh2.close()
			t.Fatalf("expected plugins.install to fail with install_recovery_pending when untracked pre-WAL backups exist, got=%+v", pwResp.Error)
		}
		pwh2.close()

		pwh3, err := newHost(pwPlugins, pwData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		defer pwh3.close()
		pwh3.mu.Lock()
		pwRec := pwh3.findFunctionalLocked("r25walprewal")
		pwVer := ""
		if pwRec != nil {
			pwVer = pwRec.manifest.Version
		}
		pwh3.mu.Unlock()
		if pwVer != "1.0.0" {
			t.Fatalf("expected r25walprewal to recover v1.0.0 from pre-WAL backups on restart, got=%q", pwVer)
		}
		pwRaw, err := os.ReadFile(filepath.Join(pwDataDir, "storage.json"))
		if err != nil || string(pwRaw) != `{"legacy":1}` {
			t.Fatalf("expected r25walprewal legacy storage restored intact, raw=%q err=%v", string(pwRaw), err)
		}

		ulData := t.TempDir()
		ulOp := newOpID()
		if err := writeLifecycleTx(ulData, lifecycleTx{OpID: ulOp, Kind: "install", PluginID: "r25unlinksync"}); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(ulData, 0o300); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = os.Chmod(ulData, 0o700)
		})
		if err := removeLifecycleTx(ulData, ulOp); err == nil {
			t.Fatal("expected removeLifecycleTx to fail when dataDir sync fails after unlink")
		}
		if _, statErr := os.Lstat(lifecycleTxPath(ulData, ulOp)); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("expected WAL file to have been unlinked before dataDir sync failed, statErr=%v", statErr)
		}
		if err := removeLifecycleTx(ulData, ulOp); err == nil {
			t.Fatal("expected removeLifecycleTx retry on ENOENT to still fail while dataDir sync fails")
		}
		if err := os.Chmod(ulData, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := removeLifecycleTx(ulData, ulOp); err != nil {
			t.Fatalf("expected removeLifecycleTx to succeed once dataDir sync succeeds, err=%v", err)
		}

		fpParent := t.TempDir()
		if err := os.Chmod(fpParent, 0o300); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = os.Chmod(fpParent, 0o700)
		})
		fpData := filepath.Join(fpParent, "fresh-data")
		fpInstalled := filepath.Join(fpData, "installed")
		if err := ensureDirDurable(fpInstalled); err == nil {
			t.Fatal("expected ensureDirDurable to fail when existing parent directory cannot be synced")
		}
		if _, statErr := os.Stat(fpData); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("expected ensureDirDurable to remove newly created dirs on parent sync failure, err=%v", statErr)
		}
		if err := os.Chmod(fpParent, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := ensureDirDurable(fpInstalled); err != nil {
			t.Fatalf("expected ensureDirDurable to succeed once parent directory is syncable, err=%v", err)
		}
	}

	okPlugins := t.TempDir()
	okData := t.TempDir()
	var okMu sync.Mutex
	var okEvents [][]pluginSnapshot
	okh, err := newHostWithOptions(okPlugins, okData, "", "UTC", hostOptions{
		onEvent: func(event string, payload any) {
			if event != "server.snapshotChanged" {
				return
			}
			m, ok := payload.(map[string]any)
			if !ok {
				return
			}
			list, ok := m["plugins"].([]pluginSnapshot)
			if !ok {
				return
			}
			okMu.Lock()
			okEvents = append(okEvents, slices.Clone(list))
			okMu.Unlock()
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer okh.close()
	fbSrc2 := makeSrc("r24folderok", "1.0.0", []string{"storage", "fs.folder"})
	fbInstall2, _ := json.Marshal(map[string]any{"sourceDir": fbSrc2, "approveCapabilities": false})
	if resp := okh.dispatch(t.Context(), request{Method: "plugins.install", Params: fbInstall2}); resp.Error != nil {
		t.Fatalf("install r24folderok failed: %+v", resp.Error)
	}
	okMu.Lock()
	okEvents = nil
	okMu.Unlock()
	fbEnable2, _ := json.Marshal(map[string]any{"pluginId": "r24folderok", "enabled": true, "approveCapabilities": true})
	fbResp2 := okh.dispatch(t.Context(), request{Method: "plugins.setEnabled", Params: fbEnable2})
	if fbResp2.Error == nil || fbResp2.Error.Code != protocol.CodeFolderNotSelected {
		t.Fatalf("expected setEnabled unbound fs.folder branch to return CodeFolderNotSelected, got=%+v", fbResp2.Error)
	}
	okMu.Lock()
	fbEventCount2 := len(okEvents)
	var fbGranted2 []string
	if fbEventCount2 > 0 {
		for _, item := range okEvents[fbEventCount2-1] {
			if item.PluginID == "r24folderok" {
				fbGranted2 = slices.Clone(item.GrantedCapabilities)
			}
		}
	}
	okMu.Unlock()
	if fbEventCount2 == 0 || !slices.Contains(fbGranted2, "storage") {
		t.Fatalf("expected setEnabled unbound fs.folder durable branch to emit server.snapshotChanged with committed storage grant, events=%d granted=%v", fbEventCount2, fbGranted2)
	}

	sfFolder := t.TempDir()
	sfBind, _ := json.Marshal(map[string]any{"pluginId": "r24folderok", "folderPath": sfFolder})
	if resp := okh.dispatch(t.Context(), request{Method: "plugins.setFolder", Params: sfBind}); resp.Error != nil {
		t.Fatalf("setFolder bind failed: %+v", resp.Error)
	}
	sfEnable, _ := json.Marshal(map[string]any{"pluginId": "r24folderok", "enabled": true})
	if resp := okh.dispatch(t.Context(), request{Method: "plugins.setEnabled", Params: sfEnable}); resp.Error != nil {
		t.Fatalf("setEnabled bound failed: %+v", resp.Error)
	}
	okh.mu.Lock()
	sfEntry := okh.findFunctionalLocked("r24folderok")
	okh.mu.Unlock()
	if sfEntry == nil {
		t.Fatal("expected r24folderok to be loaded")
	}
	sfEntry.opMu.Lock()
	sfDone := make(chan *protocol.Error, 1)
	go func() {
		_, err := okh.setFolder(setFolderParams{PluginID: "r24folderok", FolderPath: ""})
		sfDone <- err
	}()
	sfDeadline := time.Now().Add(5 * time.Second)
	stackBuf := make([]byte, 1<<20)
	sfBlockedOnOpMu := false
	for time.Now().Before(sfDeadline) {
		n := runtime.Stack(stackBuf, true)
		stacks := string(stackBuf[:n])
		for _, block := range strings.Split(stacks, "\n\n") {
			if strings.Contains(block, "(*host).setFolder") && strings.Contains(block, "(*Mutex).Lock") {
				sfBlockedOnOpMu = true
				break
			}
		}
		if sfBlockedOnOpMu {
			break
		}
		runtime.Gosched()
		time.Sleep(time.Millisecond)
	}
	if !sfBlockedOnOpMu {
		sfEntry.opMu.Unlock()
		t.Fatal("timed out waiting for setFolder goroutine to block on opMu")
	}
	okh.mu.Lock()
	sfEntry.manifest.Capabilities = []string{"storage"}
	okh.mu.Unlock()
	sfEntry.opMu.Unlock()
	if sfErr := <-sfDone; sfErr == nil || sfErr.Code != protocol.CodeCapabilityDenied {
		t.Fatalf("expected concurrent setFolder after fs.folder removal to return CodeCapabilityDenied, got=%+v", sfErr)
	}
	okh.mu.Lock()
	sfStillEnabled := sfEntry.enabled
	okh.mu.Unlock()
	if !sfStillEnabled {
		t.Fatal("expected r24folderok to remain enabled after concurrent denied setFolder clear")
	}

	piPlugins := t.TempDir()
	piData := t.TempDir()
	piInstalled := filepath.Join(piData, "installed")
	if err := os.MkdirAll(piInstalled, 0o700); err != nil {
		t.Fatal(err)
	}
	piSrc := makeSrc("r25partialinst", "1.0.0", []string{})
	if err := os.WriteFile(filepath.Join(piSrc, "extra.txt"), []byte("optional"), 0o600); err != nil {
		t.Fatal(err)
	}
	piTarget := filepath.Join(piInstalled, "r25partialinst")
	if err := os.Rename(piSrc, piTarget); err != nil {
		t.Fatal(err)
	}
	if _, err := writeStageIdentity(piTarget); err != nil {
		t.Fatal(err)
	}
	piFP, err := hashDir(piTarget)
	if err != nil {
		t.Fatal(err)
	}
	piID, err := dirIdentity(piTarget)
	if err != nil || piID == "" {
		t.Fatalf("expected non-empty token dirIdentity, id=%q err=%v", piID, err)
	}
	piOp := newOpID()
	if err := writeLifecycleTx(piData, lifecycleTx{
		OpID:              piOp,
		Kind:              "install",
		PluginID:          "r25partialinst",
		TargetDir:         piTarget,
		StagedFingerprint: piFP,
		StagedIdentity:    piID,
	}); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(piTarget, "extra.txt")); err != nil {
		t.Fatal(err)
	}
	prSrc := makeSrc("r26partialreload", "2.0.0", []string{})
	if err := os.WriteFile(filepath.Join(prSrc, "extra.txt"), []byte("optional"), 0o600); err != nil {
		t.Fatal(err)
	}
	prTarget := filepath.Join(piInstalled, "r26partialreload")
	if err := os.Rename(prSrc, prTarget); err != nil {
		t.Fatal(err)
	}
	if _, err := writeStageIdentity(prTarget); err != nil {
		t.Fatal(err)
	}
	prFP, err := hashDir(prTarget)
	if err != nil {
		t.Fatal(err)
	}
	prID, err := dirIdentity(prTarget)
	if err != nil || prID == "" {
		t.Fatalf("expected non-empty token dirIdentity, id=%q err=%v", prID, err)
	}
	prOp := newOpID()
	if err := saveRegistry(piData, registryFile{
		Plugins: map[string]registryRecord{
			"r26partialreload": {
				PluginID:            "r26partialreload",
				Source:              "local",
				Enabled:             true,
				Revision:            1,
				GrantedCapabilities: []string{},
			},
		},
	}); err != nil {
		t.Fatal(err)
	}
	if err := writeLifecycleTx(piData, lifecycleTx{
		OpID:              prOp,
		Kind:              "reload",
		PluginID:          "r26partialreload",
		TargetDir:         prTarget,
		StagedFingerprint: prFP,
		StagedIdentity:    prID,
		BackupDir:         filepath.Join(piInstalled, ".backup-r26partialreload.missing"),
	}); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(prTarget, "extra.txt")); err != nil {
		t.Fatal(err)
	}
	pih, err := newHost(piPlugins, piData, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	defer pih.close()
	pih.mu.Lock()
	piLoaded := pih.findFunctionalLocked("r25partialinst") != nil
	prLoaded := pih.findFunctionalLocked("r26partialreload") != nil
	pih.mu.Unlock()
	if piLoaded {
		t.Fatal("expected partially-deleted uncommitted install matching StagedIdentity NOT to load")
	}
	if prLoaded {
		t.Fatal("expected partially-deleted uncommitted missing-backup reload matching StagedIdentity NOT to load")
	}
	if _, statErr := os.Lstat(lifecycleTxPath(piData, prOp)); statErr != nil {
		t.Fatalf("expected uncommitted missing-backup reload WAL with matching StagedIdentity to remain on disk, err=%v", statErr)
	}

	suPlugins := t.TempDir()
	suData := t.TempDir()
	suInstalled := filepath.Join(suData, "installed")
	if err := os.MkdirAll(suInstalled, 0o700); err != nil {
		t.Fatal(err)
	}
	suInstSrc := makeSrc("r27statinst", "1.0.0", []string{})
	suInstTarget := filepath.Join(suInstalled, "r27statinst")
	if err := os.Rename(suInstSrc, suInstTarget); err != nil {
		t.Fatal(err)
	}
	suInstInfo, err := os.Lstat(suInstTarget)
	if err != nil {
		t.Fatal(err)
	}
	suInstFP, err := hashDir(suInstTarget)
	if err != nil {
		t.Fatal(err)
	}
	if err := writeLifecycleTx(suData, lifecycleTx{
		OpID:              newOpID(),
		Kind:              "install",
		PluginID:          "r27statinst",
		TargetDir:         suInstTarget,
		StagedFingerprint: suInstFP,
		StagedIdentity:    statDirIdentity(suInstInfo),
	}); err != nil {
		t.Fatal(err)
	}
	suRelSrc := makeSrc("r27statrel", "2.0.0", []string{})
	suRelTarget := filepath.Join(suInstalled, "r27statrel")
	if err := os.Rename(suRelSrc, suRelTarget); err != nil {
		t.Fatal(err)
	}
	suRelInfo, err := os.Lstat(suRelTarget)
	if err != nil {
		t.Fatal(err)
	}
	suRelFP, err := hashDir(suRelTarget)
	if err != nil {
		t.Fatal(err)
	}
	if err := saveRegistry(suData, registryFile{
		Plugins: map[string]registryRecord{
			"r27statrel": {
				PluginID:            "r27statrel",
				Source:              "local",
				Enabled:             true,
				Revision:            1,
				GrantedCapabilities: []string{},
			},
		},
	}); err != nil {
		t.Fatal(err)
	}
	if err := writeLifecycleTx(suData, lifecycleTx{
		OpID:              newOpID(),
		Kind:              "reload",
		PluginID:          "r27statrel",
		TargetDir:         suRelTarget,
		StagedFingerprint: suRelFP,
		StagedIdentity:    statDirIdentity(suRelInfo),
		BackupDir:         filepath.Join(suInstalled, ".backup-r27statrel.missing"),
	}); err != nil {
		t.Fatal(err)
	}
	suh, err := newHost(suPlugins, suData, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	defer suh.close()
	suh.mu.Lock()
	suInstLoaded := suh.findFunctionalLocked("r27statinst") != nil
	suRelLoaded := suh.findFunctionalLocked("r27statrel") != nil
	suh.mu.Unlock()
	if suInstLoaded {
		t.Fatal("expected legacy stat: install WAL target to be removed and NOT loaded")
	}
	if suRelLoaded {
		t.Fatal("expected legacy stat: missing-backup reload WAL target to be removed and NOT loaded")
	}
	if _, statErr := os.Lstat(suInstTarget); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("expected legacy stat: install target removed, statErr=%v", statErr)
	}
	if _, statErr := os.Lstat(suRelTarget); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("expected legacy stat: reload target removed, statErr=%v", statErr)
	}

	nbPlugins := t.TempDir()
	nbData := t.TempDir()
	nbInstalled := filepath.Join(nbData, "installed")
	if err := os.MkdirAll(nbInstalled, 0o700); err != nil {
		t.Fatal(err)
	}
	nbSrc := makeSrc("r28nobackup", "2.0.0", []string{})
	nbTarget := filepath.Join(nbInstalled, "r28nobackup")
	if err := os.Rename(nbSrc, nbTarget); err != nil {
		t.Fatal(err)
	}
	nbFP, err := hashDir(nbTarget)
	if err != nil {
		t.Fatal(err)
	}
	if err := saveRegistry(nbData, registryFile{
		Plugins: map[string]registryRecord{
			"r28nobackup": {
				PluginID:            "r28nobackup",
				Source:              "local",
				Enabled:             true,
				Revision:            1,
				GrantedCapabilities: []string{},
			},
		},
	}); err != nil {
		t.Fatal(err)
	}
	if err := writeLifecycleTx(nbData, lifecycleTx{
		OpID:              newOpID(),
		Kind:              "reload",
		PluginID:          "r28nobackup",
		TargetDir:         nbTarget,
		StagedFingerprint: nbFP,
		NoBackup:          true,
	}); err != nil {
		t.Fatal(err)
	}
	nbh, err := newHost(nbPlugins, nbData, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	defer nbh.close()
	nbh.mu.Lock()
	nbLoaded := nbh.findFunctionalLocked("r28nobackup") != nil
	nbh.mu.Unlock()
	if nbLoaded {
		t.Fatal("expected uncommitted noBackup reload with empty StagedIdentity NOT to load")
	}
	if _, statErr := os.Lstat(nbTarget); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("expected uncommitted noBackup reload target removed, statErr=%v", statErr)
	}

	dlBase := t.TempDir()
	dlTarget := filepath.Join(dlBase, "missing-mount")
	if err := os.MkdirAll(dlTarget, 0o700); err != nil {
		t.Fatal(err)
	}
	dlLink := filepath.Join(dlBase, "data-link")
	symErr := os.Symlink(dlTarget, dlLink)
	if symErr != nil {
		if runtime.GOOS != "windows" {
			t.Fatalf("expected symlink creation to succeed on %s: %v", runtime.GOOS, symErr)
		}
	} else {
		if err := ensureDirDurable(filepath.Join(dlLink, "valid-sub")); err != nil {
			t.Fatalf("expected ensureDirDurable under valid directory symlink to succeed, err=%v", err)
		}
		if err := os.RemoveAll(dlTarget); err != nil {
			t.Fatal(err)
		}
		if err := ensureDirDurable(dlLink); err == nil {
			t.Fatal("expected ensureDirDurable on dangling directory symlink to fail")
		}
		if err := ensureDirDurable(filepath.Join(dlLink, "installed")); err == nil {
			t.Fatal("expected ensureDirDurable under dangling directory symlink to fail")
		}
		if linfo, lerr := os.Lstat(dlLink); lerr != nil || linfo.Mode()&os.ModeSymlink == 0 {
			t.Fatalf("expected dangling directory symlink preserved after ensureDirDurable failure, linfo=%v lerr=%v", linfo, lerr)
		}
	}

	if id, ok := winCreationDirIdentity(fakeWinDirInfo{hi: 12, lo: 34, mode: os.ModeDir | 0o700}); !ok || id != "win:12:34:700" {
		t.Fatalf("expected non-zero win CreationTime identity, got id=%q ok=%v", id, ok)
	}
	if id, ok := winCreationDirIdentity(fakeWinDirInfo{hi: 0, lo: 0, mode: os.ModeDir | 0o700}); ok || id != "" {
		t.Fatalf("expected zero win CreationTime rejected, got id=%q ok=%v", id, ok)
	}

	spPlugins := t.TempDir()
	spData := t.TempDir()
	spInstalled := filepath.Join(spData, "installed")
	if err := os.MkdirAll(spInstalled, 0o700); err != nil {
		t.Fatal(err)
	}
	spStagedSrc := makeSrc("r29stagingpresent", "1.0.0", []string{})
	spStagingDir := filepath.Join(spInstalled, ".staging-r29present")
	if err := os.Rename(spStagedSrc, spStagingDir); err != nil {
		t.Fatal(err)
	}
	spFP, err := hashDir(spStagingDir)
	if err != nil {
		t.Fatal(err)
	}
	spRestoredSrc := makeSrc("r29stagingpresent", "1.0.0", []string{})
	spTarget := filepath.Join(spInstalled, "r29stagingpresent")
	if err := os.Rename(spRestoredSrc, spTarget); err != nil {
		t.Fatal(err)
	}
	if err := saveRegistry(spData, registryFile{
		Plugins: map[string]registryRecord{
			"r29stagingpresent": {
				PluginID:            "r29stagingpresent",
				Source:              "local",
				Enabled:             true,
				Revision:            1,
				GrantedCapabilities: []string{},
			},
		},
	}); err != nil {
		t.Fatal(err)
	}
	if err := writeLifecycleTx(spData, lifecycleTx{
		OpID:              newOpID(),
		Kind:              "reload",
		PluginID:          "r29stagingpresent",
		TargetDir:         spTarget,
		StagingDir:        spStagingDir,
		StagedFingerprint: spFP,
		NoBackup:          true,
	}); err != nil {
		t.Fatal(err)
	}
	sph, err := newHost(spPlugins, spData, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	defer sph.close()
	sph.mu.Lock()
	spLoaded := sph.findFunctionalLocked("r29stagingpresent") != nil
	sph.mu.Unlock()
	if !spLoaded {
		t.Fatal("expected user-restored target preserved and loaded when StagingDir was still present before swap")
	}

	tgBase := t.TempDir()
	tgStaging := filepath.Join(tgBase, ".staging-tg")
	if err := os.MkdirAll(tgStaging, 0o700); err != nil {
		t.Fatal(err)
	}
	if _, _, err := beginDirectorySwapTo(tgStaging, filepath.Join(tgBase, "gone"), filepath.Join(tgBase, ".backup-gone.1"), "fp", "tok:1"); err == nil {
		t.Fatal("expected beginDirectorySwapTo to fail when backupDir is set but targetDir disappeared")
	}

	if runtime.GOOS == "windows" {
		jBase := t.TempDir()
		if platformVolumeFSName == nil {
			t.Fatal("expected platformVolumeFSName initialized on Windows")
		}
		jFS := platformVolumeFSName(jBase)
		if jFS == "" {
			t.Fatalf("expected Windows volume filesystem name for %s", jBase)
		}
		if strings.EqualFold(jFS, "NTFS") || strings.EqualFold(jFS, "ReFS") {
			jTarget := filepath.Join(jBase, "real-data")
			if err := os.MkdirAll(jTarget, 0o700); err != nil {
				t.Fatal(err)
			}
			jLink := filepath.Join(jBase, "data-junction")
			if out, jErr := exec.Command("cmd", "/c", "mklink", "/J", jLink, jTarget).CombinedOutput(); jErr != nil {
				t.Fatalf("expected mklink /J to create Windows junction on %s: %v (%s)", jFS, jErr, string(out))
			}
			if err := ensureDirDurable(filepath.Join(jLink, "installed")); err != nil {
				t.Fatalf("expected ensureDirDurable under valid Windows junction to succeed, err=%v", err)
			}
			if err := os.RemoveAll(jTarget); err != nil {
				t.Fatal(err)
			}
			if err := ensureDirDurable(jLink); err == nil {
				t.Fatal("expected ensureDirDurable on dangling Windows junction to fail")
			}
			if err := ensureDirDurable(filepath.Join(jLink, "installed")); err == nil {
				t.Fatal("expected ensureDirDurable under dangling Windows junction to fail")
			}
			if _, lerr := os.Lstat(jLink); lerr != nil {
				t.Fatalf("expected dangling Windows junction preserved after ensureDirDurable failure, err=%v", lerr)
			}
		}
	}

	cmPlugins := t.TempDir()
	cmData := t.TempDir()
	cmInstalled := filepath.Join(cmData, "installed")
	if err := os.MkdirAll(cmInstalled, 0o700); err != nil {
		t.Fatal(err)
	}
	cmOrig := makeSrc("r30copymarker", "1.0.0", []string{})
	if _, err := writeStageIdentity(cmOrig); err != nil {
		t.Fatal(err)
	}
	cmOrigID, err := dirIdentity(cmOrig)
	if err != nil {
		t.Fatal(err)
	}
	expectComposite := runtime.GOOS != "windows"
	if runtime.GOOS == "windows" && platformVolumeFSName != nil {
		cmFS := platformVolumeFSName(cmOrig)
		expectComposite = strings.EqualFold(cmFS, "NTFS") || strings.EqualFold(cmFS, "ReFS")
	}
	if expectComposite && !strings.Contains(cmOrigID, "@") {
		t.Fatalf("expected composite tok@kernel identity on supported volume, got=%q", cmOrigID)
	}
	if strings.Contains(cmOrigID, "@") {
		cmFP, err := hashDir(cmOrig)
		if err != nil {
			t.Fatal(err)
		}
		cmTokRaw, err := os.ReadFile(filepath.Join(cmOrig, stageIdentityFile))
		if err != nil {
			t.Fatal(err)
		}
		cmCopy := makeSrc("r30copymarker", "1.0.0", []string{})
		if err := os.WriteFile(filepath.Join(cmCopy, stageIdentityFile), cmTokRaw, 0o600); err != nil {
			t.Fatal(err)
		}
		cmTarget := filepath.Join(cmInstalled, "r30copymarker")
		if err := os.Rename(cmCopy, cmTarget); err != nil {
			t.Fatal(err)
		}
		if err := saveRegistry(cmData, registryFile{
			Plugins: map[string]registryRecord{
				"r30copymarker": {
					PluginID:            "r30copymarker",
					Source:              "local",
					Enabled:             true,
					Revision:            1,
					GrantedCapabilities: []string{},
				},
			},
		}); err != nil {
			t.Fatal(err)
		}
		cmOp := newOpID()
		if err := writeLifecycleTx(cmData, lifecycleTx{
			OpID:              cmOp,
			Kind:              "reload",
			PluginID:          "r30copymarker",
			TargetDir:         cmTarget,
			StagedFingerprint: cmFP,
			StagedIdentity:    cmOrigID,
			NoBackup:          true,
		}); err != nil {
			t.Fatal(err)
		}
		cmh, err := newHost(cmPlugins, cmData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		defer cmh.close()
		cmh.mu.Lock()
		cmLoaded := cmh.findFunctionalLocked("r30copymarker") != nil
		cmh.mu.Unlock()
		if !cmLoaded {
			t.Fatal("expected user-restored full copy carrying .xtwork-stage-id preserved on composite kernel-ID volume")
		}
		if _, statErr := os.Lstat(lifecycleTxPath(cmData, cmOp)); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("expected stale WAL removed when target is a different-kernel-ID copy, statErr=%v", statErr)
		}
		if _, statErr := os.Lstat(filepath.Join(cmTarget, stageIdentityFile)); statErr != nil {
			t.Fatalf("expected copied directory marker preserved after startup, err=%v", statErr)
		}

		clearStageIdentity(cmTarget, cmOrigID)
		if _, statErr := os.Lstat(filepath.Join(cmTarget, stageIdentityFile)); statErr != nil {
			t.Fatalf("expected clearStageIdentity NOT to remove marker from copied directory with different kernel ID, err=%v", statErr)
		}

		if runtime.GOOS == "windows" && expectComposite {
			lpBase := t.TempDir()
			for len(lpBase) < 250 {
				lpBase = filepath.Join(lpBase, strings.Repeat("d", 40))
			}
			if err := os.MkdirAll(lpBase, 0o700); err != nil {
				t.Fatal(err)
			}
			lpDirA := filepath.Join(lpBase, "plugin-long-a")
			lpDirB := filepath.Join(lpBase, "plugin-long-b")
			if len(lpDirA) < 248 || len(lpDirB) < 248 {
				t.Fatalf("expected long Windows paths >= 248 chars, got lenA=%d lenB=%d", len(lpDirA), len(lpDirB))
			}
			if err := os.MkdirAll(lpDirA, 0o700); err != nil {
				t.Fatal(err)
			}
			if _, err := writeStageIdentity(lpDirA); err != nil {
				t.Fatal(err)
			}
			lpID, err := dirIdentity(lpDirA)
			if err != nil || !strings.HasPrefix(lpID, "tok:") || !strings.Contains(lpID, "@winid") {
				t.Fatalf("expected Windows long-path composite dirIdentity, got=%q err=%v", lpID, err)
			}
			if err := os.Rename(lpDirA, lpDirB); err != nil {
				t.Fatal(err)
			}
			if !sameStagedIdentity(lpDirB, lpID) {
				t.Fatalf("expected Windows long-path composite identity to match after rename, id=%q", lpID)
			}
		}

		ltPlugins := t.TempDir()
		ltData := t.TempDir()
		ltInstalled := filepath.Join(ltData, "installed")
		if err := os.MkdirAll(ltInstalled, 0o700); err != nil {
			t.Fatal(err)
		}
		ltCopy := makeSrc("r31legacytok", "1.0.0", []string{})
		ltTok, err := writeStageIdentity(ltCopy)
		if err != nil {
			t.Fatal(err)
		}
		ltTarget := filepath.Join(ltInstalled, "r31legacytok")
		if err := os.Rename(ltCopy, ltTarget); err != nil {
			t.Fatal(err)
		}
		ltFP, err := hashDir(ltTarget)
		if err != nil {
			t.Fatal(err)
		}
		if err := saveRegistry(ltData, registryFile{
			Plugins: map[string]registryRecord{
				"r31legacytok": {
					PluginID:            "r31legacytok",
					Source:              "local",
					Enabled:             true,
					Revision:            1,
					GrantedCapabilities: []string{},
				},
			},
		}); err != nil {
			t.Fatal(err)
		}
		ltOp := newOpID()
		if err := writeLifecycleTx(ltData, lifecycleTx{
			OpID:              ltOp,
			Kind:              "reload",
			PluginID:          "r31legacytok",
			TargetDir:         ltTarget,
			StagedFingerprint: ltFP,
			StagedIdentity:    ltTok,
			NoBackup:          true,
		}); err != nil {
			t.Fatal(err)
		}
		lth, err := newHost(ltPlugins, ltData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		lth.mu.Lock()
		ltLoaded := lth.findFunctionalLocked("r31legacytok") != nil
		lth.mu.Unlock()
		lth.close()
		if ltLoaded {
			t.Fatal("expected legacy plain tok: WAL on kernel-ID volume to block loading via skipLocalIDs")
		}
		if _, statErr := os.Lstat(ltTarget); statErr != nil {
			t.Fatalf("expected legacy plain tok: WAL on kernel-ID volume NOT to delete target directory, err=%v", statErr)
		}
		if _, statErr := os.Lstat(lifecycleTxPath(ltData, ltOp)); statErr != nil {
			t.Fatalf("expected legacy plain tok: WAL on kernel-ID volume retained on disk, err=%v", statErr)
		}
		lth2, err := newHost(ltPlugins, ltData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		defer lth2.close()
		lth2.mu.Lock()
		ltLoaded2 := lth2.findFunctionalLocked("r31legacytok") != nil
		lth2.mu.Unlock()
		if ltLoaded2 {
			t.Fatal("expected legacy plain tok: WAL to keep blocking load on second startup")
		}
		if _, statErr := os.Lstat(lifecycleTxPath(ltData, ltOp)); statErr != nil {
			t.Fatalf("expected legacy plain tok: WAL still retained after second startup, err=%v", statErr)
		}
		clearStageIdentity(ltTarget, ltTok)
		if _, statErr := os.Lstat(filepath.Join(ltTarget, stageIdentityFile)); statErr != nil {
			t.Fatalf("expected clearStageIdentity NOT to remove marker for legacy plain tok: on kernel-ID volume, err=%v", statErr)
		}
	}

	ciSrc := makeSrc("r30caseid", "1.0.0", []string{})
	if err := os.WriteFile(filepath.Join(ciSrc, ".XTWORK-STAGE-ID"), []byte("user"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, ciErr := stageAndValidatePlugin(ciSrc, t.TempDir()); ciErr == nil || ciErr.Code != protocol.CodePluginManifestInvalid {
		t.Fatalf("expected case-variant .XTWORK-STAGE-ID rejected during staging, got=%+v", ciErr)
	}

	qDir := makeSrc("r30quota", "1.0.0", []string{})
	for i := 0; i < 510; i++ {
		if err := os.WriteFile(filepath.Join(qDir, fmt.Sprintf("f%03d.txt", i)), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := writeStageIdentity(qDir); err != nil {
		t.Fatal(err)
	}
	if _, err := plugins.Validate(os.DirFS(qDir)); err != nil {
		t.Fatalf("expected 512-file plugin plus valid 32-byte hex .xtwork-stage-id to pass plugins.Validate, err=%v", err)
	}
	if err := os.WriteFile(filepath.Join(qDir, stageIdentityFile), []byte("not-a-valid-32-byte-hex-stage-token-payload"), 0o600); err != nil {
		t.Fatal(err)
	}
	hasDiagMsg := func(err error, want string) bool {
		var diagErr *plugins.DiagnosticError
		if !errors.As(err, &diagErr) {
			return false
		}
		for _, d := range diagErr.Diagnostics {
			if strings.Contains(d.Message, want) {
				return true
			}
		}
		return false
	}
	if _, err := plugins.Validate(os.DirFS(qDir)); !hasDiagMsg(err, "Plugin exceeds the 512 file limit.") {
		t.Fatalf("expected 512 file limit diagnostic for invalid .xtwork-stage-id, err=%v", err)
	}

	qbDir := makeSrc("r32bytequota", "1.0.0", []string{})
	qbBaseSize := int64(0)
	qbEntries, err := os.ReadDir(qbDir)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range qbEntries {
		info, infoErr := entry.Info()
		if infoErr != nil {
			t.Fatal(infoErr)
		}
		qbBaseSize += info.Size()
	}
	padSize := (16 << 20) - qbBaseSize
	if err := os.WriteFile(filepath.Join(qbDir, "pad.bin"), make([]byte, padSize), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := writeStageIdentity(qbDir); err != nil {
		t.Fatal(err)
	}
	if _, err := plugins.Validate(os.DirFS(qbDir)); err != nil {
		t.Fatalf("expected exact 16 MiB plugin plus valid 32-byte hex .xtwork-stage-id to pass plugins.Validate, err=%v", err)
	}
	if err := os.WriteFile(filepath.Join(qbDir, stageIdentityFile), []byte(strings.Repeat("z", 32)), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := plugins.Validate(os.DirFS(qbDir)); !hasDiagMsg(err, "Plugin exceeds the 16 MiB limit.") {
		t.Fatalf("expected 16 MiB limit diagnostic for 32-byte non-hex .xtwork-stage-id, err=%v", err)
	}

	if runtime.GOOS != "windows" {
		chPlugins := t.TempDir()
		chData := t.TempDir()
		chInstalled := filepath.Join(chData, "installed")
		if err := os.MkdirAll(chInstalled, 0o700); err != nil {
			t.Fatal(err)
		}
		chSrc := makeSrc("r31chmodreload", "2.0.0", []string{})
		chTarget := filepath.Join(chInstalled, "r31chmodreload")
		if err := os.Rename(chSrc, chTarget); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(chTarget, 0o700); err != nil {
			t.Fatal(err)
		}
		if info, err := os.Lstat(chTarget); err != nil || info.Mode().Perm() != 0o700 {
			t.Fatalf("expected initial chTarget perm 0o700, info=%v err=%v", info, err)
		}
		if _, err := writeStageIdentity(chTarget); err != nil {
			t.Fatal(err)
		}
		chFP, err := hashDir(chTarget)
		if err != nil {
			t.Fatal(err)
		}
		chID, err := dirIdentity(chTarget)
		if err != nil {
			t.Fatal(err)
		}
		if err := saveRegistry(chData, registryFile{
			Plugins: map[string]registryRecord{
				"r31chmodreload": {
					PluginID:            "r31chmodreload",
					Source:              "local",
					Enabled:             true,
					Revision:            1,
					GrantedCapabilities: []string{},
				},
			},
		}); err != nil {
			t.Fatal(err)
		}
		if err := writeLifecycleTx(chData, lifecycleTx{
			OpID:              newOpID(),
			Kind:              "reload",
			PluginID:          "r31chmodreload",
			TargetDir:         chTarget,
			StagedFingerprint: chFP,
			StagedIdentity:    chID,
			NoBackup:          true,
		}); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(chTarget, 0o755); err != nil {
			t.Fatal(err)
		}
		if info, err := os.Lstat(chTarget); err != nil || info.Mode().Perm() != 0o755 {
			t.Fatalf("expected changed chTarget perm 0o755, info=%v err=%v", info, err)
		}
		chh, err := newHost(chPlugins, chData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		defer chh.close()
		chh.mu.Lock()
		chLoaded := chh.findFunctionalLocked("r31chmodreload") != nil
		chh.mu.Unlock()
		if chLoaded {
			t.Fatal("expected uncommitted noBackup reload after chmod 0o700->0o755 to be rolled back and NOT loaded")
		}
		if _, statErr := os.Lstat(chTarget); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("expected uncommitted noBackup reload target removed after chmod 0o700->0o755, statErr=%v", statErr)
		}
	}

	if canChmod {
		umPlugins := t.TempDir()
		umData := t.TempDir()
		umInstalled := filepath.Join(umData, "installed")
		if err := os.MkdirAll(umInstalled, 0o700); err != nil {
			t.Fatal(err)
		}
		umSrc := makeSrc("r32unreadablemarker", "2.0.0", []string{})
		umTarget := filepath.Join(umInstalled, "r32unreadablemarker")
		if err := os.Rename(umSrc, umTarget); err != nil {
			t.Fatal(err)
		}
		if _, err := writeStageIdentity(umTarget); err != nil {
			t.Fatal(err)
		}
		umID, err := dirIdentity(umTarget)
		if err != nil || !strings.Contains(umID, "@") {
			t.Fatalf("expected composite dirIdentity for r32unreadablemarker, got=%q err=%v", umID, err)
		}
		umFP, err := hashDir(umTarget)
		if err != nil {
			t.Fatal(err)
		}
		if err := saveRegistry(umData, registryFile{
			Plugins: map[string]registryRecord{
				"r32unreadablemarker": {
					PluginID:            "r32unreadablemarker",
					Source:              "local",
					Enabled:             true,
					Revision:            1,
					GrantedCapabilities: []string{},
				},
			},
		}); err != nil {
			t.Fatal(err)
		}
		umOp := newOpID()
		if err := writeLifecycleTx(umData, lifecycleTx{
			OpID:              umOp,
			Kind:              "reload",
			PluginID:          "r32unreadablemarker",
			TargetDir:         umTarget,
			StagedFingerprint: umFP,
			StagedIdentity:    umID,
			NoBackup:          true,
		}); err != nil {
			t.Fatal(err)
		}
		umMarkerPath := filepath.Join(umTarget, stageIdentityFile)
		if err := os.Chmod(umMarkerPath, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = os.Chmod(umMarkerPath, 0o600)
		})
		if _, readErr := os.ReadFile(umMarkerPath); readErr == nil {
			t.Fatal("expected reading chmod 0o000 .xtwork-stage-id to fail")
		}
		umh, err := newHost(umPlugins, umData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		umh.mu.Lock()
		umLoaded := umh.findFunctionalLocked("r32unreadablemarker") != nil
		umh.mu.Unlock()
		umh.close()
		if umLoaded {
			t.Fatal("expected uncommitted reload with unreadable .xtwork-stage-id NOT to load")
		}
		if _, statErr := os.Lstat(umTarget); statErr != nil {
			t.Fatalf("expected target dir retained when .xtwork-stage-id is unreadable, err=%v", statErr)
		}
		if _, statErr := os.Lstat(lifecycleTxPath(umData, umOp)); statErr != nil {
			t.Fatalf("expected WAL retained when .xtwork-stage-id is unreadable, err=%v", statErr)
		}
		if err := os.Chmod(umMarkerPath, 0o600); err != nil {
			t.Fatal(err)
		}
		umh2, err := newHost(umPlugins, umData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		defer umh2.close()
		if _, statErr := os.Lstat(umTarget); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("expected uncommitted reload target removed once .xtwork-stage-id is readable, statErr=%v", statErr)
		}
		if _, statErr := os.Lstat(lifecycleTxPath(umData, umOp)); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("expected WAL removed once uncommitted reload rolled back, statErr=%v", statErr)
		}

		uiPlugins := t.TempDir()
		uiData := t.TempDir()
		uiInstalled := filepath.Join(uiData, "installed")
		if err := os.MkdirAll(uiInstalled, 0o700); err != nil {
			t.Fatal(err)
		}
		uiSrc := makeSrc("r34unreadableinst", "1.0.0", []string{})
		uiTarget := filepath.Join(uiInstalled, "r34unreadableinst")
		if err := os.Rename(uiSrc, uiTarget); err != nil {
			t.Fatal(err)
		}
		if _, err := writeStageIdentity(uiTarget); err != nil {
			t.Fatal(err)
		}
		uiID, err := dirIdentity(uiTarget)
		if err != nil || !strings.Contains(uiID, "@") {
			t.Fatalf("expected composite dirIdentity for r34unreadableinst, got=%q err=%v", uiID, err)
		}
		uiFP, err := hashDir(uiTarget)
		if err != nil {
			t.Fatal(err)
		}
		uiOp := newOpID()
		if err := writeLifecycleTx(uiData, lifecycleTx{
			OpID:              uiOp,
			Kind:              "install",
			PluginID:          "r34unreadableinst",
			TargetDir:         uiTarget,
			StagedFingerprint: uiFP,
			StagedIdentity:    uiID,
		}); err != nil {
			t.Fatal(err)
		}
		uiMarkerPath := filepath.Join(uiTarget, stageIdentityFile)
		if err := os.Chmod(uiMarkerPath, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = os.Chmod(uiMarkerPath, 0o600)
		})
		if _, readErr := os.ReadFile(uiMarkerPath); readErr == nil {
			t.Fatal("expected reading chmod 0o000 install .xtwork-stage-id to fail")
		}
		uih, err := newHost(uiPlugins, uiData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		uih.mu.Lock()
		uiLoaded := uih.findFunctionalLocked("r34unreadableinst") != nil
		uih.mu.Unlock()
		uih.close()
		if uiLoaded {
			t.Fatal("expected uncommitted install with unreadable .xtwork-stage-id NOT to load")
		}
		if _, statErr := os.Lstat(uiTarget); statErr != nil {
			t.Fatalf("expected install target retained when .xtwork-stage-id is unreadable, err=%v", statErr)
		}
		if _, statErr := os.Lstat(lifecycleTxPath(uiData, uiOp)); statErr != nil {
			t.Fatalf("expected install WAL retained when .xtwork-stage-id is unreadable, err=%v", statErr)
		}
		if err := os.Chmod(uiMarkerPath, 0o600); err != nil {
			t.Fatal(err)
		}
		uih2, err := newHost(uiPlugins, uiData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		defer uih2.close()
		if _, statErr := os.Lstat(uiTarget); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("expected uncommitted install target removed once .xtwork-stage-id is readable, statErr=%v", statErr)
		}
		if _, statErr := os.Lstat(lifecycleTxPath(uiData, uiOp)); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("expected install WAL removed once rolled back, statErr=%v", statErr)
		}

		wsPlugins := t.TempDir()
		wsData := t.TempDir()
		wsInstalled := filepath.Join(wsData, "installed")
		if err := os.MkdirAll(wsInstalled, 0o700); err != nil {
			t.Fatal(err)
		}
		wsStaging := filepath.Join(wsInstalled, ".staging-keep-on-wal-err")
		if err := os.MkdirAll(wsStaging, 0o700); err != nil {
			t.Fatal(err)
		}
		wsDataTmp := filepath.Join(wsData, ".lifecycle-tmp-keep-on-wal-err")
		if err := os.WriteFile(wsDataTmp, []byte("tmp"), 0o600); err != nil {
			t.Fatal(err)
		}
		wsOp := newOpID()
		if err := writeLifecycleTx(wsData, lifecycleTx{
			OpID:       wsOp,
			Kind:       "install",
			PluginID:   "r30walsweep",
			StagingDir: wsStaging,
		}); err != nil {
			t.Fatal(err)
		}
		wsWal := lifecycleTxPath(wsData, wsOp)
		if err := os.Chmod(wsWal, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = os.Chmod(wsWal, 0o600)
		})
		wsh, err := newHost(wsPlugins, wsData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		wsh.close()
		if _, statErr := os.Lstat(wsStaging); statErr != nil {
			t.Fatalf("expected .staging-* preserved when walScanFailed is true, err=%v", statErr)
		}
		if _, statErr := os.Lstat(wsDataTmp); statErr != nil {
			t.Fatalf("expected dataDir .lifecycle-tmp-* preserved when walScanFailed is true, err=%v", statErr)
		}
		if err := os.Chmod(wsWal, 0o600); err != nil {
			t.Fatal(err)
		}
		wsh2, err := newHost(wsPlugins, wsData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		wsh2.close()
		if _, statErr := os.Lstat(wsStaging); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("expected .staging-* swept after WAL readability returns, statErr=%v", statErr)
		}
		if _, statErr := os.Lstat(wsDataTmp); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("expected dataDir .lifecycle-tmp-* swept after WAL readability returns, statErr=%v", statErr)
		}
	}

	makeAppSrc := func(id, version string) string {
		dir := t.TempDir()
		manifest := fmt.Sprintf(`{
			"api": 2,
			"id": %q,
			"name": %q,
			"version": %q,
			"kind": "appearance",
			"description": "Round 34 appearance plugin",
			"icon": "palette",
			"contributes": {
				"theme": {
					"id": %q,
					"tokens": { "background": "#101010", "foreground": "#f7f7f7" }
				}
			}
		}`, id, "App "+version, version, id+"-theme")
		if err := os.WriteFile(filepath.Join(dir, "plugin.json"), []byte(manifest), 0o600); err != nil {
			t.Fatal(err)
		}
		return dir
	}

	if expectComposite {
		tgPlugins := t.TempDir()
		tgData := t.TempDir()
		tgh, err := newHost(tgPlugins, tgData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		defer tgh.close()

		countWals := func(dir string) int {
			entries, readErr := os.ReadDir(dir)
			if readErr != nil {
				return 0
			}
			n := 0
			for _, e := range entries {
				if strings.HasPrefix(e.Name(), ".lifecycle-tx-") && strings.HasSuffix(e.Name(), ".json") {
					n++
				}
			}
			return n
		}

		var bareKernelIDSeen string
		beforeStageIdentityHook = func(stagingDir string) {
			_ = os.Remove(filepath.Join(stagingDir, stageIdentityFile))
			bareKernelIDSeen, _ = dirIdentity(stagingDir)
		}
		t.Cleanup(func() {
			beforeStageIdentityHook = nil
		})

		tgInstSrc := makeSrc("r34tokinst", "1.0.0", []string{})
		if _, perr := tgh.installPlugin(installParams{SourceDir: tgInstSrc}); perr == nil || perr.Details["reason"] != "install_tx_failed" {
			t.Fatalf("expected installPlugin to reject missing .xtwork-stage-id with install_tx_failed, got=%+v", perr)
		}
		if bareKernelIDSeen == "" || strings.HasPrefix(bareKernelIDSeen, "tok:") {
			t.Fatalf("expected bare non-empty kernel ID when marker removed on kernel-ID volume, got=%q", bareKernelIDSeen)
		}
		if countWals(tgData) != 0 {
			t.Fatalf("expected zero WAL files written on tok: guard rejection, got=%d", countWals(tgData))
		}
		if _, statErr := os.Lstat(filepath.Join(tgData, "installed", "r34tokinst")); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("expected install target not created when tok: guard rejects, statErr=%v", statErr)
		}

		beforeStageIdentityHook = nil
		tgFuncV1 := makeSrc("r34tokfunc", "1.0.0", []string{})
		if _, perr := tgh.installPlugin(installParams{SourceDir: tgFuncV1}); perr != nil {
			t.Fatalf("install functional plugin failed: %+v", perr)
		}
		tgAppV1 := makeAppSrc("r34tokapp", "1.0.0")
		if _, perr := tgh.installPlugin(installParams{SourceDir: tgAppV1}); perr != nil {
			t.Fatalf("install appearance plugin failed: %+v", perr)
		}

		beforeStageIdentityHook = func(stagingDir string) {
			_ = os.Remove(filepath.Join(stagingDir, stageIdentityFile))
			bareKernelIDSeen, _ = dirIdentity(stagingDir)
		}
		bareKernelIDSeen = ""
		tgFuncV2 := makeSrc("r34tokfunc", "2.0.0", []string{})
		if _, perr := tgh.reloadPlugin(reloadParams{PluginID: "r34tokfunc", SourceDir: tgFuncV2}); perr == nil || perr.Details["reason"] != "reload_tx_failed" {
			t.Fatalf("expected functional reloadPlugin to reject missing .xtwork-stage-id with reload_tx_failed, got=%+v", perr)
		}
		if bareKernelIDSeen == "" || strings.HasPrefix(bareKernelIDSeen, "tok:") {
			t.Fatalf("expected bare kernel ID on functional reload hook, got=%q", bareKernelIDSeen)
		}
		if countWals(tgData) != 0 {
			t.Fatalf("expected zero WAL files written after rejected functional reload, got=%d", countWals(tgData))
		}
		if raw, readErr := os.ReadFile(filepath.Join(tgData, "installed", "r34tokfunc", "plugin.json")); readErr != nil || !strings.Contains(string(raw), `"1.0.0"`) {
			t.Fatalf("expected original functional plugin untouched after rejected reload, err=%v raw=%s", readErr, string(raw))
		}

		bareKernelIDSeen = ""
		tgAppV2 := makeAppSrc("r34tokapp", "2.0.0")
		if _, perr := tgh.reloadPlugin(reloadParams{PluginID: "r34tokapp", SourceDir: tgAppV2}); perr == nil || perr.Details["reason"] != "reload_tx_failed" {
			t.Fatalf("expected appearance reloadPlugin to reject missing .xtwork-stage-id with reload_tx_failed, got=%+v", perr)
		}
		if bareKernelIDSeen == "" || strings.HasPrefix(bareKernelIDSeen, "tok:") {
			t.Fatalf("expected bare kernel ID on appearance reload hook, got=%q", bareKernelIDSeen)
		}
		if countWals(tgData) != 0 {
			t.Fatalf("expected zero WAL files written after rejected appearance reload, got=%d", countWals(tgData))
		}
		if raw, readErr := os.ReadFile(filepath.Join(tgData, "installed", "r34tokapp", "plugin.json")); readErr != nil || !strings.Contains(string(raw), `"1.0.0"`) {
			t.Fatalf("expected original appearance plugin untouched after rejected reload, err=%v raw=%s", readErr, string(raw))
		}
		beforeStageIdentityHook = nil

		for _, tc := range []struct {
			name       string
			kind       string
			withBackup bool
		}{
			{name: "r34missingrel", kind: "reload", withBackup: false},
			{name: "r34missingbakrel", kind: "reload", withBackup: true},
			{name: "r34missinginst", kind: "install", withBackup: false},
		} {
			mmPlugins := t.TempDir()
			mmData := t.TempDir()
			mmInstalled := filepath.Join(mmData, "installed")
			if err := os.MkdirAll(mmInstalled, 0o700); err != nil {
				t.Fatal(err)
			}
			mmSrc := makeSrc(tc.name, "2.0.0", []string{})
			mmTarget := filepath.Join(mmInstalled, tc.name)
			if err := os.Rename(mmSrc, mmTarget); err != nil {
				t.Fatal(err)
			}
			if _, err := writeStageIdentity(mmTarget); err != nil {
				t.Fatal(err)
			}
			mmID, err := dirIdentity(mmTarget)
			if err != nil || !strings.Contains(mmID, "@") {
				t.Fatalf("expected composite dirIdentity for %s, got=%q err=%v", tc.name, mmID, err)
			}
			mmFP, err := hashDir(mmTarget)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.Remove(filepath.Join(mmTarget, stageIdentityFile)); err != nil {
				t.Fatal(err)
			}
			mmBackup := ""
			if tc.withBackup {
				mmBackupSrc := makeSrc(tc.name, "1.0.0", []string{})
				mmBackup = filepath.Join(mmInstalled, ".backup-"+tc.name+".r34")
				if err := os.Rename(mmBackupSrc, mmBackup); err != nil {
					t.Fatal(err)
				}
			}
			if tc.kind == "reload" {
				if err := saveRegistry(mmData, registryFile{
					Plugins: map[string]registryRecord{
						tc.name: {
							PluginID:            tc.name,
							Source:              "local",
							Enabled:             true,
							Revision:            1,
							GrantedCapabilities: []string{},
						},
					},
				}); err != nil {
					t.Fatal(err)
				}
			}
			mmOp := newOpID()
			if err := writeLifecycleTx(mmData, lifecycleTx{
				OpID:              mmOp,
				Kind:              tc.kind,
				PluginID:          tc.name,
				TargetDir:         mmTarget,
				BackupDir:         mmBackup,
				StagedFingerprint: mmFP,
				StagedIdentity:    mmID,
				NoBackup:          tc.kind == "reload" && !tc.withBackup,
			}); err != nil {
				t.Fatal(err)
			}
			mmh, err := newHost(mmPlugins, mmData, "", "UTC")
			if err != nil {
				t.Fatal(err)
			}
			mmh.mu.Lock()
			mmLoaded := mmh.findFunctionalLocked(tc.name) != nil
			mmh.mu.Unlock()
			mmh.close()
			if mmLoaded {
				t.Fatalf("expected %s with missing .xtwork-stage-id on matching kernel ID NOT to load", tc.name)
			}
			if _, statErr := os.Lstat(mmTarget); statErr != nil {
				t.Fatalf("expected %s target retained when marker missing on matching kernel ID, err=%v", tc.name, statErr)
			}
			if _, statErr := os.Lstat(lifecycleTxPath(mmData, mmOp)); statErr != nil {
				t.Fatalf("expected %s WAL retained when marker missing on matching kernel ID, err=%v", tc.name, statErr)
			}
		}

		prevWinMatch := platformMatchKernelDirID
		platformMatchKernelDirID = func(path string, info os.FileInfo, expected string) (bool, error) {
			return false, errors.New("simulated windows file id query failure")
		}
		t.Cleanup(func() {
			platformMatchKernelDirID = prevWinMatch
		})
		wfPlugins := t.TempDir()
		wfData := t.TempDir()
		wfInstalled := filepath.Join(wfData, "installed")
		if err := os.MkdirAll(wfInstalled, 0o700); err != nil {
			t.Fatal(err)
		}
		wfSrc := makeSrc("r34winiderr", "2.0.0", []string{})
		wfTarget := filepath.Join(wfInstalled, "r34winiderr")
		if err := os.Rename(wfSrc, wfTarget); err != nil {
			t.Fatal(err)
		}
		wfTok, err := writeStageIdentity(wfTarget)
		if err != nil {
			t.Fatal(err)
		}
		wfFP, err := hashDir(wfTarget)
		if err != nil {
			t.Fatal(err)
		}
		if err := saveRegistry(wfData, registryFile{
			Plugins: map[string]registryRecord{
				"r34winiderr": {
					PluginID:            "r34winiderr",
					Source:              "local",
					Enabled:             true,
					Revision:            1,
					GrantedCapabilities: []string{},
				},
			},
		}); err != nil {
			t.Fatal(err)
		}
		wfOp := newOpID()
		if err := writeLifecycleTx(wfData, lifecycleTx{
			OpID:              wfOp,
			Kind:              "reload",
			PluginID:          "r34winiderr",
			TargetDir:         wfTarget,
			StagedFingerprint: wfFP,
			StagedIdentity:    wfTok + "@winid128:0000000000000001:0102030405060708090a0b0c0d0e0f10",
			NoBackup:          true,
		}); err != nil {
			t.Fatal(err)
		}
		wfh, err := newHost(wfPlugins, wfData, "", "UTC")
		if err != nil {
			t.Fatal(err)
		}
		wfh.mu.Lock()
		wfLoaded := wfh.findFunctionalLocked("r34winiderr") != nil
		wfh.mu.Unlock()
		wfh.close()
		platformMatchKernelDirID = prevWinMatch
		if wfLoaded {
			t.Fatal("expected Windows kernel-ID query failure to fail closed and block loading")
		}
		if _, statErr := os.Lstat(wfTarget); statErr != nil {
			t.Fatalf("expected target retained on Windows kernel-ID query failure, err=%v", statErr)
		}
		if _, statErr := os.Lstat(lifecycleTxPath(wfData, wfOp)); statErr != nil {
			t.Fatalf("expected WAL retained on Windows kernel-ID query failure, err=%v", statErr)
		}

		for _, withBackup := range []bool{false, true} {
			rcPlugins := t.TempDir()
			rcData := t.TempDir()
			rcInstalled := filepath.Join(rcData, "installed")
			if err := os.MkdirAll(rcInstalled, 0o700); err != nil {
				t.Fatal(err)
			}
			rcIDName := "r34toctounobak"
			if withBackup {
				rcIDName = "r34toctoubak"
			}
			rcStaged := makeSrc(rcIDName, "2.0.0", []string{})
			rcTarget := filepath.Join(rcInstalled, rcIDName)
			if err := os.Rename(rcStaged, rcTarget); err != nil {
				t.Fatal(err)
			}
			if _, err := writeStageIdentity(rcTarget); err != nil {
				t.Fatal(err)
			}
			rcID, err := dirIdentity(rcTarget)
			if err != nil || !strings.Contains(rcID, "@") {
				t.Fatalf("expected composite dirIdentity for %s, got=%q err=%v", rcIDName, rcID, err)
			}
			rcFP, err := hashDir(rcTarget)
			if err != nil {
				t.Fatal(err)
			}
			rcUserCopy := makeSrc(rcIDName, "1.0.0", []string{})
			if err := os.WriteFile(filepath.Join(rcUserCopy, "user-marker.txt"), []byte("restored-by-user"), 0o600); err != nil {
				t.Fatal(err)
			}
			rcBackup := ""
			if withBackup {
				rcBakSrc := makeSrc(rcIDName, "0.9.0", []string{})
				rcBackup = filepath.Join(rcInstalled, ".backup-"+rcIDName+".r34")
				if err := os.Rename(rcBakSrc, rcBackup); err != nil {
					t.Fatal(err)
				}
			}
			if err := saveRegistry(rcData, registryFile{
				Plugins: map[string]registryRecord{
					rcIDName: {
						PluginID:            rcIDName,
						Source:              "local",
						Enabled:             true,
						Revision:            1,
						GrantedCapabilities: []string{},
					},
				},
			}); err != nil {
				t.Fatal(err)
			}
			rcOp := newOpID()
			if err := writeLifecycleTx(rcData, lifecycleTx{
				OpID:              rcOp,
				Kind:              "reload",
				PluginID:          rcIDName,
				TargetDir:         rcTarget,
				BackupDir:         rcBackup,
				StagedFingerprint: rcFP,
				StagedIdentity:    rcID,
				NoBackup:          !withBackup,
			}); err != nil {
				t.Fatal(err)
			}
			swapped := false
			beforeVerifiedMoveHook = func(dir string) {
				if swapped || dir != rcTarget {
					return
				}
				swapped = true
				_ = os.Rename(rcTarget, filepath.Join(rcInstalled, ".aside-"+rcIDName))
				_ = os.Rename(rcUserCopy, rcTarget)
			}
			t.Cleanup(func() {
				beforeVerifiedMoveHook = nil
			})
			rch, err := newHost(rcPlugins, rcData, "", "UTC")
			beforeVerifiedMoveHook = nil
			if err != nil {
				t.Fatal(err)
			}
			rch.close()
			if !swapped {
				t.Fatalf("expected beforeVerifiedMoveHook to fire for %s", rcIDName)
			}
			rawUser, readErr := os.ReadFile(filepath.Join(rcTarget, "user-marker.txt"))
			if readErr != nil || string(rawUser) != "restored-by-user" {
				t.Fatalf("expected TOCTOU swapped user directory preserved and restored to %s, err=%v content=%q", rcTarget, readErr, string(rawUser))
			}
			if _, statErr := os.Lstat(lifecycleTxPath(rcData, rcOp)); statErr != nil {
				t.Fatalf("expected WAL retained after TOCTOU mismatch for %s, err=%v", rcIDName, statErr)
			}
		}
	}

	cwPlugins := t.TempDir()
	cwData := t.TempDir()
	cwInstalled := filepath.Join(cwData, "installed")
	if err := os.MkdirAll(cwInstalled, 0o700); err != nil {
		t.Fatal(err)
	}
	cwSrc := makeSrc("r34corruptwal", "1.0.0", []string{})
	cwTarget := filepath.Join(cwInstalled, "r34corruptwal")
	if err := os.Rename(cwSrc, cwTarget); err != nil {
		t.Fatal(err)
	}
	if err := saveRegistry(cwData, registryFile{
		Plugins: map[string]registryRecord{
			"r34corruptwal": {
				PluginID:            "r34corruptwal",
				Source:              "local",
				Enabled:             true,
				Revision:            1,
				GrantedCapabilities: []string{},
			},
		},
	}); err != nil {
		t.Fatal(err)
	}
	cwStaging := filepath.Join(cwInstalled, ".staging-keep-corrupt")
	if err := os.MkdirAll(cwStaging, 0o700); err != nil {
		t.Fatal(err)
	}
	cwTmp := filepath.Join(cwData, ".lifecycle-tmp-keep-corrupt")
	if err := os.WriteFile(cwTmp, []byte("tmp"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(lifecycleTxPath(cwData, "corrupt-r34"), []byte(`{"opId":"corrupt`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, findErr := findPendingPluginTxs(cwData, "r34corruptwal", ""); findErr == nil {
		t.Fatal("expected findPendingPluginTxs to fail closed on corrupt/truncated WAL")
	}
	cwh, err := newHost(cwPlugins, cwData, "", "UTC")
	if err != nil {
		t.Fatal(err)
	}
	defer cwh.close()
	cwh.mu.Lock()
	cwLoaded := cwh.findFunctionalLocked("r34corruptwal") != nil
	cwh.mu.Unlock()
	if cwLoaded {
		t.Fatal("expected corrupt WAL to trigger walScanFailed and skip loading local plugins")
	}
	if _, statErr := os.Lstat(cwStaging); statErr != nil {
		t.Fatalf("expected .staging-* preserved on corrupt WAL, err=%v", statErr)
	}
	if _, statErr := os.Lstat(cwTmp); statErr != nil {
		t.Fatalf("expected .lifecycle-tmp-* preserved on corrupt WAL, err=%v", statErr)
	}
	cwNewSrc := makeSrc("r34corruptinst", "1.0.0", []string{})
	if _, perr := cwh.installPlugin(installParams{SourceDir: cwNewSrc}); perr == nil || perr.Details["reason"] != "install_tx_failed" {
		t.Fatalf("expected installPlugin blocked by corrupt WAL with install_tx_failed, got=%+v", perr)
	}

	sbDir := t.TempDir()
	sbSrc := filepath.Join(sbDir, "big.bin")
	sbDst := filepath.Join(sbDir, "out.bin")
	if err := os.WriteFile(sbSrc, make([]byte, 1024), 0o600); err != nil {
		t.Fatal(err)
	}
	if written, copyErr := copyRegularFile(sbSrc, sbDst, 512); !errors.Is(copyErr, errStageSizeExceeded) || written != 513 {
		t.Fatalf("expected copyRegularFile to enforce remaining budget and stop at 513 bytes, written=%d err=%v", written, copyErr)
	}
	sbPkg := makeSrc("r34stagebudget", "1.0.0", []string{})
	if err := os.WriteFile(filepath.Join(sbPkg, "a.bin"), make([]byte, 9<<20), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sbPkg, "b.bin"), make([]byte, 9<<20), 0o600); err != nil {
		t.Fatal(err)
	}
	sbInst := t.TempDir()
	if _, _, sbErr := stageAndValidatePlugin(sbPkg, sbInst); sbErr == nil || sbErr.Code != protocol.CodePluginManifestInvalid {
		t.Fatalf("expected cumulative >16 MiB staging package rejected with CodePluginManifestInvalid, got=%+v", sbErr)
	}
	if entries, err := os.ReadDir(sbInst); err != nil || len(entries) != 0 {
		t.Fatalf("expected failed staging directory cleaned up, entries=%d err=%v", len(entries), err)
	}
}

type fakeWinFiletime struct {
	LowDateTime  uint32
	HighDateTime uint32
}

type fakeWinAttrData struct {
	CreationTime fakeWinFiletime
}

type fakeWinDirInfo struct {
	hi   uint32
	lo   uint32
	mode os.FileMode
}

func (f fakeWinDirInfo) Name() string       { return "dir" }
func (f fakeWinDirInfo) Size() int64        { return 0 }
func (f fakeWinDirInfo) Mode() os.FileMode  { return f.mode }
func (f fakeWinDirInfo) ModTime() time.Time { return time.Time{} }
func (f fakeWinDirInfo) IsDir() bool        { return f.mode.IsDir() }
func (f fakeWinDirInfo) Sys() any {
	return &fakeWinAttrData{CreationTime: fakeWinFiletime{LowDateTime: f.lo, HighDateTime: f.hi}}
}
