package plugins

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/fstest"
)

func TestValidateV2FunctionalManifest(t *testing.T) {
	manifest, err := Validate(fstest.MapFS{
		"plugin.json": {Data: []byte(`{
			"id":"sample-tools",
			"name":"Sample tools",
			"version":"1.0.0",
			"api":2,
			"kind":"functional",
			"description":"Sample tools",
			"icon":"plugin-addon-puzzle",
			"worker":"worker.js",
			"capabilities":["agent.tools"],
			"contributes":{"tools":[],"views":[]}
		}`)},
		"worker.js": {Data: []byte("export const tools = {};\n")},
	})
	if err != nil {
		t.Fatal(err)
	}
	if manifest.API != 2 || manifest.Kind != "functional" || manifest.Worker != "worker.js" {
		t.Fatalf("unexpected manifest: %+v", manifest)
	}
}

func TestValidateV2AppearanceManifest(t *testing.T) {
	manifest, err := Validate(fstest.MapFS{
		"plugin.json": {Data: []byte(`{
			"id":"paper-dark",
			"name":"Paper dark",
			"version":"1.0.0",
			"api":2,
			"kind":"appearance",
			"description":"A static theme",
			"icon":"palette",
			"contributes":{"theme":{"id":"paper-dark","tokens":{"background":"#101010","foreground":"#f7f7f7"}}}
		}`)},
	})
	if err != nil {
		t.Fatal(err)
	}
	if manifest.Kind != "appearance" || manifest.Contributes.Theme == nil {
		t.Fatalf("unexpected appearance manifest: %+v", manifest)
	}
	if manifest.Contributes.Theme.Tokens["background"] != "#101010" {
		t.Fatalf("unexpected theme tokens: %+v", manifest.Contributes.Theme.Tokens)
	}
}

func TestValidateV2RejectsMixedManifest(t *testing.T) {
	_, err := Validate(fstest.MapFS{
		"plugin.json": {Data: []byte(`{
			"id":"bad-theme",
			"name":"Bad theme",
			"version":"1.0.0",
			"api":2,
			"kind":"appearance",
			"description":"Not static",
			"icon":"palette",
			"worker":"worker.js",
			"contributes":{"theme":{"id":"bad-theme","tokens":{"background":"#101010"}}}
		}`)},
		"worker.js": {Data: []byte("export const tools = {};\n")},
	})
	var diagnostics *DiagnosticError
	if !errors.As(err, &diagnostics) {
		t.Fatalf("expected diagnostics, got %v", err)
	}
	if len(diagnostics.Diagnostics) == 0 {
		t.Fatal("expected at least one diagnostic")
	}
}

func TestValidateV1DefaultsFunctionalKind(t *testing.T) {
	manifest, err := Validate(fstest.MapFS{
		"plugin.json": {Data: []byte(`{
			"id":"legacy",
			"name":"Legacy",
			"version":"1.0.0",
			"api":1,
			"description":"Legacy plugin",
			"icon":"plugin-addon-puzzle",
			"worker":"worker.js",
			"capabilities":[],
			"contributes":{"tools":[]}
		}`)},
		"worker.js": {Data: []byte("export const tools = {};\n")},
	})
	if err != nil {
		t.Fatal(err)
	}
	if manifest.Kind != "functional" {
		t.Fatalf("expected legacy functional kind, got %q", manifest.Kind)
	}
}

func TestValidateV2ContextAndToolFields(t *testing.T) {
	manifest, err := Validate(fstest.MapFS{
		"plugin.json": {Data: []byte(`{
			"id":"my-notes",
			"name":"My Notes",
			"version":"1.0.0",
			"api":2,
			"kind":"functional",
			"description":"Notes plugin",
			"icon":"book-open",
			"worker":"worker.js",
			"capabilities":["agent.tools","context"],
			"contributes":{
				"tools":[{
					"name":"list",
					"title":"List",
					"description":"List notes.",
					"inputSchema":{"type":"object"},
					"readOnly":true,
					"surface":"chip"
				}],
				"contextKinds":[
					{"kind":"my-notes","label":"Notes","mentionable":true},
					{"kind":"my-notes-tag","label":"Tag","mentionable":false}
				]
			}
		}`)},
		"worker.js": {Data: []byte("export const tools = { list: () => [] }; export const onContext = () => [];\n")},
	})
	if err != nil {
		t.Fatal(err)
	}
	if !manifest.Contributes.Tools[0].ReadOnly || manifest.Contributes.Tools[0].Surface != "chip" {
		t.Fatalf("unexpected tool fields: %+v", manifest.Contributes.Tools[0])
	}
	if len(manifest.Contributes.ContextKinds) != 2 {
		t.Fatalf("unexpected contextKinds: %+v", manifest.Contributes.ContextKinds)
	}
}

func TestValidateV2SidebarPlacements(t *testing.T) {
	for _, placement := range []string{"sidebar-top", "sidebar-bottom", "panel", "sidebar", "settings"} {
		manifest, err := Validate(fstest.MapFS{
			"plugin.json": {Data: []byte(`{
				"id":"sample-view",
				"name":"Sample View",
				"version":"1.0.0",
				"api":2,
				"kind":"functional",
				"description":"View placement test",
				"icon":"list-todo",
				"worker":"worker.js",
				"capabilities":[],
				"contributes":{"views":[{"id":"main","title":"Main","placement":"` + placement + `","entry":"ui/main.html"}]}
			}`)},
			"worker.js":    {Data: []byte("export const onView = () => ({});\n")},
			"ui/main.html": {Data: []byte("<!doctype html><html><body>ok</body></html>")},
		})
		if err != nil {
			t.Fatalf("placement %q failed validation: %v", placement, err)
		}
		if len(manifest.Contributes.Views) != 1 || manifest.Contributes.Views[0].Placement != placement {
			t.Fatalf("unexpected view placement for %q: %+v", placement, manifest.Contributes.Views)
		}
	}

	_, err := Validate(fstest.MapFS{
		"plugin.json": {Data: []byte(`{
			"id":"bad-view",
			"name":"Bad View",
			"version":"1.0.0",
			"api":2,
			"kind":"functional",
			"description":"Invalid placement",
			"icon":"puzzle",
			"worker":"worker.js",
			"capabilities":[],
			"contributes":{"views":[{"id":"main","title":"Main","placement":"sidebar-middle","entry":"ui/main.html"}]}
		}`)},
		"worker.js":    {Data: []byte("export const onView = () => ({});\n")},
		"ui/main.html": {Data: []byte("<!doctype html><html><body>ok</body></html>")},
	})
	var diag *DiagnosticError
	if !errors.As(err, &diag) {
		t.Fatalf("expected diagnostics for unsupported placement, got %v", err)
	}
}

func TestValidateV2DefaultSurface(t *testing.T) {
	for _, surface := range []string{"modal", "right-panel"} {
		manifest, err := Validate(fstest.MapFS{
			"plugin.json": {Data: []byte(`{
				"id":"sample-dock",
				"name":"Sample Dock",
				"version":"1.0.0",
				"api":2,
				"kind":"functional",
				"description":"View default surface test",
				"icon":"list-todo",
				"worker":"worker.js",
				"capabilities":[],
				"contributes":{"views":[{"id":"main","title":"Main","placement":"sidebar-top","defaultSurface":"` + surface + `","entry":"ui/main.html"}]}
			}`)},
			"worker.js":    {Data: []byte("export const onView = () => ({});\n")},
			"ui/main.html": {Data: []byte("<!doctype html><html><body>ok</body></html>")},
		})
		if err != nil {
			t.Fatalf("defaultSurface %q failed validation: %v", surface, err)
		}
		if len(manifest.Contributes.Views) != 1 || manifest.Contributes.Views[0].DefaultSurface != surface {
			t.Fatalf("unexpected view defaultSurface for %q: %+v", surface, manifest.Contributes.Views)
		}
	}

	_, err := Validate(fstest.MapFS{
		"plugin.json": {Data: []byte(`{
			"id":"bad-surface",
			"name":"Bad Surface",
			"version":"1.0.0",
			"api":2,
			"kind":"functional",
			"description":"Invalid defaultSurface",
			"icon":"puzzle",
			"worker":"worker.js",
			"capabilities":[],
			"contributes":{"views":[{"id":"main","title":"Main","placement":"sidebar-top","defaultSurface":"floating","entry":"ui/main.html"}]}
		}`)},
		"worker.js":    {Data: []byte("export const onView = () => ({});\n")},
		"ui/main.html": {Data: []byte("<!doctype html><html><body>ok</body></html>")},
	})
	var diag *DiagnosticError
	if !errors.As(err, &diag) {
		t.Fatalf("expected diagnostics for unsupported defaultSurface, got %v", err)
	}
}

func TestValidateV2RejectsInvalidContextKinds(t *testing.T) {
	_, err := Validate(fstest.MapFS{
		"plugin.json": {Data: []byte(`{
			"id":"notes",
			"name":"Notes",
			"version":"1.0.0",
			"api":2,
			"kind":"functional",
			"description":"Notes",
			"icon":"book-open",
			"worker":"worker.js",
			"capabilities":[],
			"contributes":{"contextKinds":[{"kind":"notes-item","label":"Note","mentionable":true}]}
		}`)},
		"worker.js": {Data: []byte("export const onContext = () => [];\n")},
	})
	var diag *DiagnosticError
	if !errors.As(err, &diag) {
		t.Fatalf("expected diagnostics for missing context capability, got %v", err)
	}

	builtins := []string{"image", "file", "terminal", "element", "preview-annotation", "review-comment", "mention", "skill", "thread", "environment", "response"}
	for _, b := range builtins {
		_, err := Validate(fstest.MapFS{
			"plugin.json": {Data: []byte(`{
				"id":"` + b + `",
				"name":"Collide",
				"version":"1.0.0",
				"api":2,
				"kind":"functional",
				"description":"Collide",
				"icon":"book-open",
				"worker":"worker.js",
				"capabilities":["context"],
				"contributes":{"contextKinds":[{"kind":"` + b + `","label":"X","mentionable":true}]}
			}`)},
			"worker.js": {Data: []byte("export const onContext = () => [];\n")},
		})
		if !errors.As(err, &diag) {
			t.Fatalf("expected built-in collision diagnostic for %q, got %v", b, err)
		}
	}

	_, err = Validate(fstest.MapFS{
		"plugin.json": {Data: []byte(`{
			"id":"notes",
			"name":"Notes",
			"version":"1.0.0",
			"api":2,
			"kind":"functional",
			"description":"Notes",
			"icon":"book-open",
			"worker":"worker.js",
			"capabilities":["context"],
			"contributes":{"contextKinds":[
				{"kind":"other-item","label":"Other","mentionable":true},
				{"kind":"notes-item","label":"A","mentionable":true},
				{"kind":"notes-item","label":"B","mentionable":false}
			]}
		}`)},
		"worker.js": {Data: []byte("export const onContext = () => [];\n")},
	})
	if !errors.As(err, &diag) || len(diag.Diagnostics) < 2 {
		t.Fatalf("expected prefix and duplicate diagnostics, got %v", err)
	}
}

func TestBundledPluginManifestsConformToV2Contract(t *testing.T) {
	pluginsRoot := filepath.Join("..", "..", "..", "plugins")
	entries, err := os.ReadDir(pluginsRoot)
	if err != nil {
		t.Fatal(err)
	}
	seenIDs := map[string]bool{}
	validated := 0
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		dir := filepath.Join(pluginsRoot, entry.Name())
		manifest, err := Validate(os.DirFS(dir))
		if err != nil {
			t.Fatalf("bundled plugin %s failed v2 validation: %v", entry.Name(), err)
		}
		if manifest.API != 2 {
			t.Fatalf("bundled plugin %s must declare api=2, got %d", entry.Name(), manifest.API)
		}
		if manifest.ID != entry.Name() {
			t.Fatalf("bundled plugin dir %s must match manifest id %s", entry.Name(), manifest.ID)
		}
		if seenIDs[manifest.ID] {
			t.Fatalf("duplicate bundled plugin id %s", manifest.ID)
		}
		seenIDs[manifest.ID] = true
		if manifest.Kind == "functional" && len(manifest.Contributes.ContextKinds) > 0 && !slices.Contains(manifest.Capabilities, "context") {
			t.Fatalf("bundled plugin %s contributes contextKinds without context capability", manifest.ID)
		}
		if manifest.ID == "todo" || manifest.ID == "calendar" {
			foundCreate := false
			for _, tool := range manifest.Contributes.Tools {
				if tool.Name == "create" {
					foundCreate = true
					if tool.Confirm {
						t.Fatalf("%s__create must keep confirm=false for direct chip receipt creation", manifest.ID)
					}
					if tool.Surface != "chip" {
						t.Fatalf("%s__create must declare surface=chip", manifest.ID)
					}
				}
			}
			if !foundCreate {
				t.Fatalf("%s plugin must define create tool", manifest.ID)
			}
		}
		if manifest.ID == "obsidian" {
			foundWrite := false
			for _, tool := range manifest.Contributes.Tools {
				if tool.Name == "write" {
					foundWrite = true
					if !tool.Confirm {
						t.Fatal("obsidian__write must require confirm=true")
					}
					if !strings.Contains(string(tool.InputSchema), `"expectedSha256"`) {
						t.Fatal("obsidian__write schema must require expectedSha256")
					}
				}
			}
			if !foundWrite {
				t.Fatal("obsidian plugin must define write tool")
			}
		}
		validated++
	}
	if validated < 3 {
		t.Fatalf("expected at least 3 bundled plugins, validated %d", validated)
	}
}

func TestScopedPermissionManifest(t *testing.T) {
	const valid = `{"id":"auth","name":"Auth","version":"1.0.0","api":2,"kind":"functional","description":"","icon":"key","worker":"worker.js",
 "capabilities":["network.http","openExternal","channels.write","services.provide"],
 "permissions":{"httpOrigins":["https://api.example.com"],"externalOrigins":["https://login.example.com"],
 "channel":{"baseUrl":"https://model.example.com/v1","models":["chat-1"]},"provides":[{"pluginId":"reports","method":"profile"}]},
 "contributes":{"views":[{"id":"main","title":"Login","placement":"sidebar","entry":"ui/login.html"}]}}`
	validate := func(raw string) error {
		_, err := Validate(fstest.MapFS{"plugin.json": {Data: []byte(raw)}, "worker.js": {}, "ui/login.html": {}})
		return err
	}
	if err := validate(valid); err != nil {
		t.Fatal(err)
	}
	for _, pair := range [][2]string{
		{"https://api.example.com", "http://api.example.com"},
		{"https://api.example.com", "https://*.example.com"},
		{"https://api.example.com", "https://127.0.0.1"},
		{"https://api.example.com", "https://host.local"},
		{"https://api.example.com", "https://api.example.com:8443"},
		{"https://api.example.com", "https://user@api.example.com"},
		{"https://login.example.com", "file:///tmp/plugin"},
		{"https://login.example.com", "https://login.example.com/path"},
		{"https://model.example.com/v1", "https://model.example.com/v1?apiKey=unsafe"},
		{`"network.http",`, ""},
		{`"channels.write",`, ""},
		{`"reports"`, `"auth"`},
		{`"openExternal"`, `"services.call"`},
		{`"api":2,"kind":"functional",`, `"api":1,`},
	} {
		if err := validate(strings.Replace(valid, pair[0], pair[1], 1)); !errors.Is(err, ErrInvalid) {
			t.Errorf("accepted replacement %q -> %q: %v", pair[0], pair[1], err)
		}
	}
}
