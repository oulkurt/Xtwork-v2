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
		replaced := strings.ReplaceAll(trimmed, "/", `\`)
		for len(replaced) > 3 && strings.HasSuffix(replaced, `\`) {
			replaced = strings.TrimSuffix(replaced, `\`)
		}
		return replaced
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
	fallbackDir = strings.TrimSpace(fallbackDir)
	if fallbackDir == "" {
		return currentPath
	}
	cleanedFallback := cleanPathEntryForOS(fallbackDir, goos)
	fallbackKey := normalizePathKeyForOS(cleanedFallback, goos)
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

func appendFallbackPath(currentPath, fallbackDir string) string {
	return appendFallbackPathForOS(currentPath, fallbackDir, runtime.GOOS)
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
		match("XTWORK_DOCUMENTS_DIR")
}

func buildBackendEnvironment(cfg config, environ []string, goos string) []string {
	nodeBinDir := cfg.bundledNodeBinDir()
	env := make([]string, 0, len(environ)+12)
	var currentPath string
	pathKey := "PATH"
	hasPath := false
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
			env = append(env, pair)
		}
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
		"XTWORK_PI_BINARY":       filepath.Join(cfg.resources, "runtime", "pi", bins.pi),
		"XTWORK_PLUGIN_HOST_BIN": filepath.Join(cfg.resources, "plugin-host", bins.pluginHost),
		"XTWORK_PLUGINS_DIR":     filepath.Join(cfg.resources, "plugins"),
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
	return env
}

func (cfg config) backendEnvironment() []string {
	return buildBackendEnvironment(cfg, os.Environ(), runtime.GOOS)
}
