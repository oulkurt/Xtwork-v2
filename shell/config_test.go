package main

import (
	"go/ast"
	"go/parser"
	"go/token"
	"path/filepath"
	"strings"
	"testing"
)

func TestCleanPathEntryForOS(t *testing.T) {
	for _, tc := range []struct{ goos, input, want string }{
		{"darwin", " /usr//local/../bin/ ", "/usr/bin"},
		{"linux", `/opt/a\b/./bin`, `/opt/a\b/bin`},
		{"windows", ` "C:/Program Files/Node/" `, `C:\Program Files\Node`},
		{"windows", `C:/`, `C:\`},
	} {
		if got := cleanPathEntryForOS(tc.input, tc.goos); got != tc.want {
			t.Errorf("cleanPathEntryForOS(%q, %q) = %q, want %q", tc.input, tc.goos, got, tc.want)
		}
	}

	positions := token.NewFileSet()
	file, err := parser.ParseFile(positions, "config.go", nil, parser.SkipObjectResolution)
	if err != nil {
		t.Fatal(err)
	}
	for _, decl := range file.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Name.Name != "cleanPathEntryForOS" {
			continue
		}
		for selector := range ast.Preorder(fn.Body) {
			if sel, ok := selector.(*ast.SelectorExpr); ok && sel.Sel.Name == "Clean" {
				if pkg, ok := sel.X.(*ast.Ident); ok && pkg.Name == "filepath" {
					t.Errorf("%s: cleanPathEntryForOS uses host-dependent filepath.Clean for target paths", positions.Position(sel.Pos()))
				}
			}
		}
		return
	}
	t.Fatal("cleanPathEntryForOS missing from config.go")
}

func TestExternalURLAllowlist(t *testing.T) {
	allowed := []string{
		"https://example.com",
		"http://127.0.0.1:8080/path",
		"mailto:support@example.com",
	}
	for _, raw := range allowed {
		if err := externalURL(raw); err != nil {
			t.Fatalf("expected %q to be allowed, got %v", raw, err)
		}
	}

	rejected := []string{
		"",
		"file:///etc/passwd",
		"javascript:alert(1)",
		"data:text/html,<h1>x</h1>",
		"xtwork-v2://open",
		"http://",
		"mailto:",
	}
	for _, raw := range rejected {
		if err := externalURL(raw); err == nil {
			t.Fatalf("expected %q to be rejected", raw)
		}
	}
}

func TestBackendEnvironmentDisablesTelemetryAndIsolatesDataDir(t *testing.T) {
	t.Setenv("T3CODE_TELEMETRY_ENABLED", "true")
	dataDir := filepath.Join(t.TempDir(), "Xtwork-v2")
	cfg := config{
		resources: t.TempDir(),
		dataDir:   dataDir,
		brandFile: filepath.Join(t.TempDir(), "brand.json"),
	}
	env := cfg.backendEnvironment()
	if got := envValue(env, "T3CODE_TELEMETRY_ENABLED"); got != "false" {
		t.Fatalf("expected T3CODE_TELEMETRY_ENABLED=false, got %q", got)
	}
	if got := envValue(env, "XTWORK_DATA_DIR"); got != dataDir {
		t.Fatalf("expected XTWORK_DATA_DIR=%q, got %q", dataDir, got)
	}
	if strings.HasSuffix(filepath.Clean(dataDir), ".t3") {
		t.Fatalf("dataDir must not point to ~/.t3: %q", dataDir)
	}
	if got := envValue(env, "XTWORK_DOCUMENTS_DIR"); got == "" {
		t.Fatalf("expected non-empty XTWORK_DOCUMENTS_DIR")
	}
}

func TestBackendEnvironmentPreservesExplicitDocumentsDir(t *testing.T) {
	customDocs := filepath.Join(t.TempDir(), "CustomDocuments")
	t.Setenv("XTWORK_DOCUMENTS_DIR", customDocs)
	cfg := config{
		resources: t.TempDir(),
		dataDir:   filepath.Join(t.TempDir(), "Xtwork-v2"),
		brandFile: filepath.Join(t.TempDir(), "brand.json"),
	}
	env := cfg.backendEnvironment()
	if got := envValue(env, "XTWORK_DOCUMENTS_DIR"); got != filepath.Clean(customDocs) {
		t.Fatalf("expected XTWORK_DOCUMENTS_DIR=%q, got %q", filepath.Clean(customDocs), got)
	}
}

func TestPlatformResourceBinNames(t *testing.T) {
	win := platformResourceBinNames("windows")
	if win.node != "node.exe" || win.pi != "pi.cmd" || win.pluginHost != "xtwork-plugin-host.exe" {
		t.Fatalf("unexpected windows bin names: %+v", win)
	}
	mac := platformResourceBinNames("darwin")
	if mac.node != "node" || mac.pi != "pi" || mac.pluginHost != "xtwork-plugin-host" {
		t.Fatalf("unexpected darwin bin names: %+v", mac)
	}
}

func TestNormalizeBrandingUsesFormalStageDefault(t *testing.T) {
	got := normalizeBranding(branding{Name: "小瞳 Work"})
	if got.DisplayName != "小瞳 Work" {
		t.Fatalf("expected displayName fallback to Name, got %q", got.DisplayName)
	}
	if got.StageLabel != "Latest" {
		t.Fatalf("expected non-Alpha default stageLabel Latest, got %q", got.StageLabel)
	}
	custom := normalizeBranding(branding{Name: "小瞳 Work", DisplayName: "小瞳 Work v2", StageLabel: "Beta"})
	if custom.DisplayName != "小瞳 Work v2" || custom.StageLabel != "Beta" {
		t.Fatalf("expected explicit branding fields preserved, got %+v", custom)
	}
}
