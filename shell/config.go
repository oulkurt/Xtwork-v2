package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/egoist/mygo"
)

type platformResourceBins struct {
	node       string
	pi         string
	pluginHost string
}

func platformResourceBinNames(goos string) platformResourceBins {
	if goos == "windows" {
		return platformResourceBins{
			node:       "node.exe",
			pi:         "pi.cmd",
			pluginHost: "xtwork-plugin-host.exe",
		}
	}
	return platformResourceBins{
		node:       "node",
		pi:         "pi",
		pluginHost: "xtwork-plugin-host",
	}
}

type branding struct {
	Name        string `json:"name"`
	DisplayName string `json:"displayName"`
	StageLabel  string `json:"stageLabel"`
	Version     string `json:"version"`
}

type config struct {
	brand         branding
	brandFile     string
	resources     string
	dataDir       string
	node          string
	serverEntry   string
	eventKitURL   string
	eventKitToken string
}

func normalizeBranding(brand branding) branding {
	if brand.DisplayName == "" {
		brand.DisplayName = brand.Name
	}
	if brand.StageLabel == "" {
		brand.StageLabel = "Latest"
	}
	return brand
}

func loadConfig() (config, error) {
	resources, err := mygo.App.Path(mygo.PathResources)
	if err != nil {
		return config{}, fmt.Errorf("find app resources: %w", err)
	}
	brandFile := environmentPath("XTWORK_BRAND_CONFIG", resources, "brand.json")
	data, err := os.ReadFile(brandFile)
	if err != nil {
		return config{}, fmt.Errorf("read desktop brand configuration: %w", err)
	}
	var brand branding
	if err := json.Unmarshal(data, &brand); err != nil {
		return config{}, fmt.Errorf("decode desktop brand configuration: %w", err)
	}
	if brand.Name == "" {
		return config{}, fmt.Errorf("desktop brand configuration requires name")
	}
	brand = normalizeBranding(brand)
	if version := mygo.App.Version(); version != "" {
		brand.Version = version
	}
	dataDir := os.Getenv("XTWORK_DATA_DIR")
	if dataDir == "" {
		dir, err := os.UserConfigDir()
		if err != nil {
			return config{}, fmt.Errorf("find application data directory: %w", err)
		}
		dataDir = filepath.Join(dir, "Xtwork-v2")
	}
	dataDir, err = filepath.Abs(dataDir)
	if err != nil {
		return config{}, fmt.Errorf("resolve application data directory: %w", err)
	}
	bins := platformResourceBinNames(runtime.GOOS)
	node, err := exec.LookPath(environmentPath("XTWORK_NODE", resources, "node", "bin", bins.node))
	if err != nil {
		return config{}, fmt.Errorf("find Node executable: %w", err)
	}
	node, err = filepath.Abs(node)
	if err != nil {
		return config{}, err
	}
	entry, err := filepath.Abs(environmentPath("XTWORK_SERVER_ENTRY", resources, "server", "dist", "bin.mjs"))
	if err != nil {
		return config{}, err
	}
	if _, err := os.Stat(entry); err != nil {
		return config{}, fmt.Errorf("find packaged T3 server: %w", err)
	}
	brandFile, err = filepath.Abs(brandFile)
	if err != nil {
		return config{}, err
	}
	return config{
		brand:       brand,
		brandFile:   brandFile,
		resources:   resources,
		dataDir:     dataDir,
		node:        node,
		serverEntry: entry,
	}, nil
}

func environmentPath(key string, fallback ...string) string {
	if path := os.Getenv(key); path != "" {
		return path
	}
	return filepath.Join(fallback...)
}

func (cfg config) bundledNodeBinDir() string {
	if cfg.node != "" {
		return filepath.Clean(filepath.Dir(cfg.node))
	}
	if cfg.resources != "" {
		candidate := filepath.Join(cfg.resources, "node", "bin")
		if info, err := os.Stat(candidate); err == nil && info.IsDir() {
			return filepath.Clean(candidate)
		}
	}
	return ""
}

func pathListSeparatorForOS(goos string) string {
	if goos == "windows" {
		return ";"
	}
	return ":"
}

func cleanWindowsPath(raw string) string {
	slash := strings.ReplaceAll(raw, `\`, "/")
	if strings.HasPrefix(slash, "//") {
		rest := strings.TrimLeft(slash, "/")
		if rest == "" {
			return `\\`
		}
		parts := strings.SplitN(rest, "/", 3)
		if len(parts) < 2 || parts[0] == "" || parts[1] == "" {
			cleaned := path.Clean("/" + rest)
			return `\` + strings.ReplaceAll(cleaned, "/", `\`)
		}
		prefix := `\\` + parts[0] + `\` + parts[1]
		if len(parts) == 2 || strings.Trim(parts[2], "/") == "" {
			return prefix
		}
		sub := path.Clean("/" + parts[2])
		if sub == "/" {
			return prefix
		}
		return prefix + strings.ReplaceAll(sub, "/", `\`)
	}
	if len(slash) >= 2 && ((slash[0] >= 'A' && slash[0] <= 'Z') || (slash[0] >= 'a' && slash[0] <= 'z')) && slash[1] == ':' {
		drive := slash[:2]
		rest := slash[2:]
		if rest == "" {
			return drive
		}
		if strings.HasPrefix(rest, "/") {
			cleaned := path.Clean(rest)
			if cleaned == "/" {
				return drive + `\`
			}
			return drive + strings.ReplaceAll(cleaned, "/", `\`)
		}
		cleaned := path.Clean(rest)
		return drive + strings.ReplaceAll(cleaned, "/", `\`)
	}
	cleaned := path.Clean(slash)
	return strings.ReplaceAll(cleaned, "/", `\`)
}

func cleanPathEntryForOS(entry, goos string) string {
	trimmed := strings.TrimSpace(entry)
	if goos == "windows" {
		trimmed = strings.Trim(trimmed, `"`)
		trimmed = strings.TrimSpace(trimmed)
	}
	if trimmed == "" {
		return ""
	}
	if goos == "windows" {
		return cleanWindowsPath(trimmed)
	}
	return path.Clean(trimmed)
}

func normalizePathKeyForOS(entry, goos string) string {
	cleaned := cleanPathEntryForOS(entry, goos)
	if goos == "windows" {
		return strings.ToLower(cleaned)
	}
	return cleaned
}

func appendFallbackPathForOS(currentPath, fallbackDir, goos string) string {
	cleanedFallback := cleanPathEntryForOS(fallbackDir, goos)
	fallbackKey := normalizePathKeyForOS(cleanedFallback, goos)
	if cleanedFallback == "" || fallbackKey == "" {
		return currentPath
	}
	sep := pathListSeparatorForOS(goos)
	if strings.TrimSpace(currentPath) == "" {
		return cleanedFallback
	}
	rawEntries := strings.Split(currentPath, sep)
	kept := make([]string, 0, len(rawEntries)+1)
	seen := make(map[string]struct{}, len(rawEntries)+1)
	for _, entry := range rawEntries {
		cleaned := cleanPathEntryForOS(entry, goos)
		if cleaned == "" {
			continue
		}
		key := normalizePathKeyForOS(cleaned, goos)
		if key == "" || key == fallbackKey {
			continue
		}
		if _, exists := seen[key]; exists {
			continue
		}
		seen[key] = struct{}{}
		kept = append(kept, cleaned)
	}
	kept = append(kept, cleanedFallback)
	return strings.Join(kept, sep)
}

func isManagedBackendEnvKey(key, goos string) bool {
	match := func(target string) bool {
		if goos == "windows" {
			return strings.EqualFold(key, target)
		}
		return key == target
	}
	return match("XTWORK_IM_BRIDGE_ENTRY") ||
		match("XTWORK_IM_DATA_DIR") ||
		match("XTWORK_COMPANION_DIR") ||
		match("XTWORK_BUNDLED_NODE_BIN") ||
		match("T3CODE_TELEMETRY_ENABLED") ||
		match("XTWORK_DATA_DIR") ||
		match("XTWORK_BRAND_CONFIG") ||
		match("XTWORK_SHELL_EVENTKIT_URL") ||
		match("XTWORK_SHELL_EVENTKIT_TOKEN") ||
		match("XTWORK_SHELL_EVENTKIT_FD") ||
		match("XTWORK_DOCUMENTS_DIR") ||
		match("XTWORK_OPEN_ARTIFACTS_RUNTIME_DIR")
}

type cachedShellEnv struct {
	Path     string `json:"path"`
	JavaHome string `json:"javaHome"`
	MiseDiff string `json:"miseDiff"`
}

func readCachedShellEnv(dataDir string) cachedShellEnv {
	if strings.TrimSpace(dataDir) == "" {
		return cachedShellEnv{}
	}
	raw, err := os.ReadFile(filepath.Join(dataDir, "shell-env-cache.json"))
	if err != nil {
		return cachedShellEnv{}
	}
	var cached cachedShellEnv
	if json.Unmarshal(raw, &cached) != nil {
		return cachedShellEnv{}
	}
	return cached
}

func mergeCachedPathForOS(cachedPath, currentPath, goos string) string {
	if strings.TrimSpace(cachedPath) == "" {
		return currentPath
	}
	sep := pathListSeparatorForOS(goos)
	seen := make(map[string]struct{})
	merged := make([]string, 0, 16)
	appendList := func(list string) {
		for _, entry := range strings.Split(list, sep) {
			cleaned := cleanPathEntryForOS(entry, goos)
			if cleaned == "" {
				continue
			}
			key := normalizePathKeyForOS(cleaned, goos)
			if key == "" {
				continue
			}
			if _, exists := seen[key]; exists {
				continue
			}
			seen[key] = struct{}{}
			merged = append(merged, cleaned)
		}
	}
	appendList(cachedPath)
	appendList(currentPath)
	return strings.Join(merged, sep)
}

func buildBackendEnvironmentWithPrepared(cfg config, environ []string, goos string) ([]string, bool) {
	nodeBinDir := cfg.bundledNodeBinDir()
	cachedEnv := readCachedShellEnv(cfg.dataDir)
	cachedPathValid := mergeCachedPathForOS(cachedEnv.Path, "", goos) != ""
	env := make([]string, 0, len(environ)+16)
	var currentPath string
	pathKey := "PATH"
	hasPath := false
	hasCompileCache := false
	hasJavaHome := false
	hasMiseDiff := false
	pathSep := pathListSeparatorForOS(goos)
	for _, pair := range environ {
		key, value, _ := strings.Cut(pair, "=")
		switch {
		case key == "PATH" || (goos == "windows" && strings.EqualFold(key, "PATH")):
			if hasPath {
				if value != "" {
					if currentPath == "" {
						currentPath = value
					} else {
						currentPath = currentPath + pathSep + value
					}
				}
				if goos == "windows" {
					pathKey = "PATH"
				}
			} else {
				pathKey = key
				currentPath = value
				hasPath = true
			}
		case isManagedBackendEnvKey(key, goos):
		default:
			if key == "NODE_COMPILE_CACHE" || (goos == "windows" && strings.EqualFold(key, "NODE_COMPILE_CACHE")) {
				hasCompileCache = strings.TrimSpace(value) != ""
			} else if key == "JAVA_HOME" || (goos == "windows" && strings.EqualFold(key, "JAVA_HOME")) {
				hasJavaHome = strings.TrimSpace(value) != ""
			} else if key == "__MISE_DIFF" {
				hasMiseDiff = strings.TrimSpace(value) != ""
			}
			env = append(env, pair)
		}
	}
	if cachedPathValid {
		currentPath = mergeCachedPathForOS(cachedEnv.Path, currentPath, goos)
		hasPath = true
	}
	if nodeBinDir != "" {
		if goos == "windows" {
			pathKey = "PATH"
		}
		env = append(env,
			pathKey+"="+appendFallbackPathForOS(currentPath, nodeBinDir, goos),
			"XTWORK_BUNDLED_NODE_BIN="+nodeBinDir,
		)
	} else if hasPath {
		env = append(env, pathKey+"="+currentPath)
	}
	if !hasJavaHome && strings.TrimSpace(cachedEnv.JavaHome) != "" {
		env = append(env, "JAVA_HOME="+strings.TrimSpace(cachedEnv.JavaHome))
	}
	if !hasMiseDiff && cachedPathValid && strings.TrimSpace(cachedEnv.MiseDiff) != "" {
		env = append(env, "__MISE_DIFF="+cachedEnv.MiseDiff)
	}
	if !hasCompileCache && strings.TrimSpace(cfg.dataDir) != "" {
		env = append(env, "NODE_COMPILE_CACHE="+filepath.Join(cfg.dataDir, "node-compile-cache"))
	}
	env = append(env,
		"T3CODE_TELEMETRY_ENABLED=false",
		"XTWORK_DATA_DIR="+cfg.dataDir,
		"XTWORK_BRAND_CONFIG="+cfg.brandFile,
	)
	if docsDir := strings.TrimSpace(os.Getenv("XTWORK_DOCUMENTS_DIR")); docsDir != "" {
		env = append(env, "XTWORK_DOCUMENTS_DIR="+filepath.Clean(docsDir))
	} else if docsDir := userDocumentsDir(); docsDir != "" {
		env = append(env, "XTWORK_DOCUMENTS_DIR="+docsDir)
	}
	bins := platformResourceBinNames(goos)
	for key, path := range map[string]string{
		"XTWORK_PI_BINARY":                  filepath.Join(cfg.resources, "runtime", "pi", bins.pi),
		"XTWORK_PLUGIN_HOST_BIN":            filepath.Join(cfg.resources, "plugin-host", bins.pluginHost),
		"XTWORK_PLUGINS_DIR":                filepath.Join(cfg.resources, "plugins"),
		"XTWORK_OPEN_ARTIFACTS_RUNTIME_DIR": filepath.Join(cfg.resources, "open-artifacts"),
	} {
		if os.Getenv(key) == "" {
			if _, err := os.Stat(path); err == nil {
				env = append(env, key+"="+path)
			}
		}
	}
	entry := environmentPath("XTWORK_IM_BRIDGE_ENTRY", cfg.resources, "im-bridge", "dist", "main.js")
	if absolute, err := filepath.Abs(entry); err == nil {
		if info, err := os.Stat(absolute); err == nil && info.Mode().IsRegular() {
			imData, imErr := filepath.Abs(environmentPath("XTWORK_IM_DATA_DIR", cfg.dataDir, "im"))
			companion, companionErr := filepath.Abs(environmentPath("XTWORK_COMPANION_DIR", cfg.dataDir, "companion"))
			if imErr == nil && companionErr == nil {
				env = append(env, "XTWORK_IM_BRIDGE_ENTRY="+absolute, "XTWORK_IM_DATA_DIR="+imData, "XTWORK_COMPANION_DIR="+companion)
			}
		}
	}
	return env, cachedPathValid
}

func buildBackendEnvironment(cfg config, environ []string, goos string) []string {
	env, _ := buildBackendEnvironmentWithPrepared(cfg, environ, goos)
	return env
}

func (cfg config) backendEnvironmentWithPrepared() ([]string, bool) {
	return buildBackendEnvironmentWithPrepared(cfg, os.Environ(), runtime.GOOS)
}

func (cfg config) backendEnvironment() []string {
	env, _ := cfg.backendEnvironmentWithPrepared()
	return env
}
