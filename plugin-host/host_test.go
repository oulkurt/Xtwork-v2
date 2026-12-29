package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestMain(m *testing.M) {
	if len(os.Args) > 1 && (os.Args[1] == "worker" || os.Args[1] == "serve") {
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
}

func TestTodoPlannerScheduleEntriesRoutinesAndArchive(t *testing.T) {
	pluginsDir, err := filepath.Abs("../plugins")
	if err != nil {
		t.Fatal(err)
	}
	h, err := newHost(pluginsDir, t.TempDir(), "", "Asia/Shanghai")
	if err != nil {
		t.Fatal(err)
	}
	defer h.close()

	call := func(method, params string, target any) {
		t.Helper()
		resp := h.dispatch(t.Context(), request{Method: method, Params: json.RawMessage(params)})
		if resp.Error != nil {
			t.Fatalf("%s(%s) failed: %+v", method, params, resp.Error)
		}
		if target != nil {
			if err := json.Unmarshal(resp.Result.(json.RawMessage), target); err != nil {
				t.Fatal(err)
			}
		}
	}

	var task struct {
		ID   string `json:"id"`
		Kind string `json:"kind"`
	}
	call("tools.invoke", `{"name":"todo__create","input":{"title":"Morning run","kind":"routine","group":"Health","duration":45,"due":"2030-06-10"},"context":{"threadId":"t-plan"}}`, &task)
	if task.ID == "" || task.Kind != "routine" {
		t.Fatalf("unexpected routine created: %+v", task)
	}

	var due struct {
		DueEntries []struct{ TaskID string } `json:"dueEntries"`
	}
	call("views.call", `{"pluginId":"todo","method":"plannerSnapshot","input":{}}`, &due)
	if len(due.DueEntries) != 1 || due.DueEntries[0].TaskID != task.ID {
		t.Fatalf("missing unplanned due date: %+v", due)
	}

	var entry struct {
		ID        string `json:"id"`
		TaskID    string `json:"taskId"`
		Date      string `json:"date"`
		StartTime string `json:"startTime"`
		Duration  int    `json:"duration"`
		Status    string `json:"status"`
	}
	call("tools.invoke", fmt.Sprintf(`{"name":"todo__plan","input":{"taskId":%q,"date":"2030-06-10","startTime":"07:30","duration":45},"context":{"threadId":"t-plan"}}`, task.ID), &entry)
	if entry.ID == "" || entry.TaskID != task.ID || entry.Date != "2030-06-10" || entry.StartTime != "07:30" || entry.Duration != 45 || entry.Status != "open" {
		t.Fatalf("unexpected planned entry: %+v", entry)
	}

	call("views.call", `{"pluginId":"todo","method":"plannerSnapshot","input":{}}`, &due)
	if len(due.DueEntries) != 0 {
		t.Fatalf("planned task also appears as a deadline: %+v", due)
	}

	var copied struct {
		ID   string `json:"id"`
		Date string `json:"date"`
	}
	call("views.call", fmt.Sprintf(`{"pluginId":"todo","method":"entryMoveNextDay","input":{"id":%q,"copy":true}}`, entry.ID), &copied)
	if copied.ID == "" || copied.ID == entry.ID || copied.Date != "2030-06-11" {
		t.Fatalf("unexpected copied entry: %+v", copied)
	}

	var prefs struct {
		WeekViewMode string `json:"weekViewMode"`
		DayCount     int    `json:"dayCount"`
	}
	call("views.call", `{"pluginId":"todo","method":"savePreferences","input":{"weekViewMode":"calendar","dayCount":3}}`, &prefs)
	if prefs.WeekViewMode != "calendar" || prefs.DayCount != 3 {
		t.Fatalf("unexpected saved preferences: %+v", prefs)
	}

	var snap struct {
		Items   []struct{ ID string } `json:"items"`
		Entries []struct{ ID string } `json:"entries"`
		Groups  []string              `json:"groups"`
		Preferences struct {
			WeekViewMode string `json:"weekViewMode"`
			DayCount     int    `json:"dayCount"`
		} `json:"preferences"`
	}
	call("views.call", `{"pluginId":"todo","method":"plannerSnapshot","input":{}}`, &snap)
	if len(snap.Items) != 1 || len(snap.Entries) != 2 || len(snap.Groups) != 1 || snap.Groups[0] != "Health" || snap.Preferences.WeekViewMode != "calendar" {
		t.Fatalf("unexpected planner snapshot: %+v", snap)
	}

	call("views.call", fmt.Sprintf(`{"pluginId":"todo","method":"archive","input":{"id":%q,"archived":true}}`, task.ID), nil)
	var activeList struct {
		Total int `json:"total"`
	}
	call("tools.invoke", `{"name":"todo__list","input":{"filter":"all","kind":"routine"}}`, &activeList)
	if activeList.Total != 0 {
		t.Fatalf("archived routine still appeared in active list: %+v", activeList)
	}
	var archivedList struct {
		Total int `json:"total"`
	}
	call("tools.invoke", `{"name":"todo__list","input":{"filter":"archived"}}`, &archivedList)
	if archivedList.Total != 1 {
		t.Fatalf("archived routine missing from archived list: %+v", archivedList)
	}

	call("tools.invoke", fmt.Sprintf(`{"name":"todo__delete","input":{"id":%q}}`, task.ID), nil)
	call("views.call", `{"pluginId":"todo","method":"plannerSnapshot","input":{}}`, &snap)
	if len(snap.Items) != 0 || len(snap.Entries) != 0 {
		t.Fatalf("deleting task did not remove its schedule entries: %+v", snap)
	}
}

func TestBuiltinTodoEntryCreatePreservesExplicitOrder(t *testing.T) {
	pluginsDir, err := filepath.Abs("../plugins")
	if err != nil {
		t.Fatal(err)
	}
	h, err := newHost(pluginsDir, t.TempDir(), "", "Asia/Shanghai")
	if err != nil {
		t.Fatal(err)
	}
	defer h.close()

	call := func(method string, raw string, dst any) {
		t.Helper()
		resp := h.dispatch(t.Context(), request{Method: method, Params: json.RawMessage(raw)})
		if resp.Error != nil {
			t.Fatalf("%s failed: %+v", method, resp.Error)
		}
		if dst != nil {
			if err := json.Unmarshal(resp.Result.(json.RawMessage), dst); err != nil {
				t.Fatalf("unmarshal %s result: %v", method, err)
			}
		}
	}

	type idRes struct {
		ID string `json:"id"`
	}
	var taskA, taskB, taskC idRes
	call("views.call", `{"pluginId":"todo","method":"create","input":{"title":"First"}}`, &taskA)
	call("views.call", `{"pluginId":"todo","method":"create","input":{"title":"Second"}}`, &taskB)
	call("views.call", `{"pluginId":"todo","method":"create","input":{"title":"Third"}}`, &taskC)

	type entryRes struct {
		ID     string `json:"id"`
		TaskID string `json:"taskId"`
		Order  int    `json:"order"`
	}
	var entryA, entryB, entryC entryRes
	call("views.call", fmt.Sprintf(`{"pluginId":"todo","method":"entryCreate","input":{"taskId":%q,"date":"2030-06-12","duration":30,"status":"open"}}`, taskA.ID), &entryA)
	call("views.call", fmt.Sprintf(`{"pluginId":"todo","method":"entryCreate","input":{"taskId":%q,"date":"2030-06-12","duration":30,"status":"open"}}`, taskB.ID), &entryB)
	call("views.call", fmt.Sprintf(`{"pluginId":"todo","method":"entryCreate","input":{"taskId":%q,"date":"2030-06-12","duration":30,"status":"open"}}`, taskC.ID), &entryC)
	if entryA.Order != 1 || entryB.Order != 2 || entryC.Order != 3 {
		t.Fatalf("unexpected initial orders: A=%d B=%d C=%d", entryA.Order, entryB.Order, entryC.Order)
	}

	call("views.call", fmt.Sprintf(`{"pluginId":"todo","method":"delete","input":{"id":%q}}`, taskB.ID), nil)
	var restoredTask idRes
	call("views.call", `{"pluginId":"todo","method":"create","input":{"title":"Second"}}`, &restoredTask)
	var restoredEntry entryRes
	call("views.call", fmt.Sprintf(`{"pluginId":"todo","method":"entryCreate","input":{"taskId":%q,"date":"2030-06-12","duration":30,"status":"open","order":%d}}`, restoredTask.ID, entryB.Order), &restoredEntry)
	if restoredEntry.Order != 2 {
		t.Fatalf("expected restored entry order 2, got %d", restoredEntry.Order)
	}

	var snap struct {
		Entries []entryRes `json:"entries"`
	}
	call("views.call", `{"pluginId":"todo","method":"plannerSnapshot","input":{}}`, &snap)
	if len(snap.Entries) != 3 {
		t.Fatalf("expected 3 entries, got %+v", snap.Entries)
	}
	if snap.Entries[0].TaskID != taskA.ID || snap.Entries[1].TaskID != restoredTask.ID || snap.Entries[2].TaskID != taskC.ID {
		t.Fatalf("restored entry lost original slot order: %+v", snap.Entries)
	}
}

func TestServeCommandListsBundledPluginsBeforeStdinEOF(t *testing.T) {
	plugins, err := filepath.Abs("../plugins")
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(t.Context(), os.Args[0], "serve", "--plugins-dir", plugins, "--data-dir", t.TempDir())
	cmd.Stdin = strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"plugins.list","params":{}}` + "\n")
	output, err := cmd.Output()
	if err != nil {
		t.Fatalf("serve exited with %v: %s", err, output)
	}
	var reply struct {
		ID     int `json:"id"`
		Result []struct {
			PluginID string `json:"pluginId"`
		} `json:"result"`
	}
	if err := json.Unmarshal(output, &reply); err != nil || reply.ID != 1 {
		t.Fatalf("serve answered plugins.list with %q: %v", output, err)
	}
	listed := map[string]bool{}
	for _, plugin := range reply.Result {
		listed[plugin.PluginID] = true
	}
	for _, id := range []string{"todo", "calendar", "obsidian"} {
		if !listed[id] {
			t.Fatalf("serve did not list bundled plugin %q: %s", id, output)
		}
	}
}
