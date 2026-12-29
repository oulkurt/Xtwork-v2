package main

import (
	"encoding/json"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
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

func TestBackendEnvironmentOpenArtifactsRuntimeDir(t *testing.T) {
	t.Setenv("XTWORK_OPEN_ARTIFACTS_RUNTIME_DIR", "")
	resources := t.TempDir()
	cfg := config{
		resources: resources,
		dataDir:   filepath.Join(t.TempDir(), "Xtwork-v2"),
		brandFile: filepath.Join(t.TempDir(), "brand.json"),
	}
	inherited := []string{"XTWORK_OPEN_ARTIFACTS_RUNTIME_DIR=/host-controlled-override"}
	env, _ := buildBackendEnvironmentWithPrepared(cfg, inherited, "darwin")
	if got := envValue(env, "XTWORK_OPEN_ARTIFACTS_RUNTIME_DIR"); got != "" {
		t.Fatalf("expected inherited XTWORK_OPEN_ARTIFACTS_RUNTIME_DIR stripped, got %q", got)
	}
	if err := os.MkdirAll(filepath.Join(resources, "open-artifacts"), 0o755); err != nil {
		t.Fatal(err)
	}
	env, _ = buildBackendEnvironmentWithPrepared(cfg, inherited, "darwin")
	want := filepath.Join(resources, "open-artifacts")
	if got := envValue(env, "XTWORK_OPEN_ARTIFACTS_RUNTIME_DIR"); got != want {
		t.Fatalf("expected XTWORK_OPEN_ARTIFACTS_RUNTIME_DIR=%q injected when resources/open-artifacts exists, got %q", want, got)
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

func TestShellEnvironmentPreparedDependsOnValidCache(t *testing.T) {
	freshDir := t.TempDir()
	freshCfg := config{
		resources: t.TempDir(),
		dataDir:   freshDir,
		brandFile: filepath.Join(t.TempDir(), "brand.json"),
	}
	_, freshPrepared := buildBackendEnvironmentWithPrepared(freshCfg, []string{"PATH=/usr/bin:/bin"}, "darwin")
	if freshPrepared {
		t.Fatal("expected shellEnvironmentPrepared=false when shell-env-cache.json is missing")
	}
	freshBootstrap := newDesktopBootstrap(freshCfg, 3000, "secret", freshPrepared)
	if freshBootstrap.ShellEnvironmentPrepared {
		t.Fatal("expected bootstrap ShellEnvironmentPrepared=false without cache")
	}
	encodedFresh, err := json.Marshal(freshBootstrap)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encodedFresh), "shellEnvironmentPrepared") {
		t.Fatalf("expected shellEnvironmentPrepared omitted on fresh install, got %s", string(encodedFresh))
	}

	for name, content := range map[string]string{
		"empty-path":      `{"path":"   "}`,
		"separators-only": `{"path":":::"}`,
		"invalid-json":    `{broken`,
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			if err := os.WriteFile(filepath.Join(dir, "shell-env-cache.json"), []byte(content), 0o600); err != nil {
				t.Fatal(err)
			}
			cfg := config{dataDir: dir}
			_, prepared := buildBackendEnvironmentWithPrepared(cfg, []string{"PATH=/usr/bin:/bin"}, "darwin")
			if prepared {
				t.Fatalf("expected shellEnvironmentPrepared=false for %s cache", name)
			}
		})
	}

	cachedDir := t.TempDir()
	cachePayload := `{"path":"/opt/homebrew/bin:/usr/local/bin","javaHome":"/Library/Java/Home","miseDiff":"diff-token"}`
	if err := os.WriteFile(filepath.Join(cachedDir, "shell-env-cache.json"), []byte(cachePayload), 0o600); err != nil {
		t.Fatal(err)
	}
	cachedCfg := config{
		resources: t.TempDir(),
		dataDir:   cachedDir,
		brandFile: filepath.Join(t.TempDir(), "brand.json"),
	}
	cachedEnv, cachedPrepared := buildBackendEnvironmentWithPrepared(cachedCfg, []string{"PATH=/usr/bin:/bin"}, "darwin")
	if !cachedPrepared {
		t.Fatal("expected shellEnvironmentPrepared=true when valid shell-env-cache.json exists")
	}
	cachedBootstrap := newDesktopBootstrap(cachedCfg, 3000, "secret", cachedPrepared)
	if !cachedBootstrap.ShellEnvironmentPrepared {
		t.Fatal("expected bootstrap ShellEnvironmentPrepared=true with valid cache")
	}
	if gotPath := envValue(cachedEnv, "PATH"); !strings.HasPrefix(gotPath, "/opt/homebrew/bin:/usr/local/bin") {
		t.Fatalf("expected cached PATH prepended, got %q", gotPath)
	}
	if gotJava := envValue(cachedEnv, "JAVA_HOME"); gotJava != "/Library/Java/Home" {
		t.Fatalf("expected cached JAVA_HOME preserved, got %q", gotJava)
	}
	if gotMise := envValue(cachedEnv, "__MISE_DIFF"); gotMise != "diff-token" {
		t.Fatalf("expected cached __MISE_DIFF preserved, got %q", gotMise)
	}
}
