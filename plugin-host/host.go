package main

import (
	"bytes"
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/oulkurt/Xtwork-v2/plugin-host/internal/plugins"
	"github.com/oulkurt/Xtwork-v2/plugin-host/internal/protocol"
	"github.com/santhosh-tekuri/jsonschema/v6"
)

const (
	defaultScheduleInterval = 5 * time.Second
	defaultIdleTimeout      = 5 * time.Minute
	maxViewAssetBytes       = 2 << 20
	crashWindow             = 10 * time.Minute
	crashThreshold          = 5
)

type hostOptions struct {
	scheduleInterval time.Duration
	idleTimeout      time.Duration
	now              func() time.Time
	onEvent          func(event string, payload any)
}

type host struct {
	executable       string
	pluginsDir       string
	dataDir          string
	installedDir     string
	disabledIDs      map[string]bool
	zone             string
	loc              *time.Location
	codec            *protocol.Codec
	audit            *auditStore
	registry         registryFile
	scheduleInterval time.Duration
	idleTimeout      time.Duration
	now              func() time.Time

	lifecycleMu sync.Mutex
	snapshotMu  sync.Mutex

	mu                      sync.Mutex
	catalog                 []toolDescriptor
	tools                   map[string]toolEntry
	plugins                 []*pluginEntry
	appearances             []*appearanceEntry
	deferredRegistryRecords map[string]registryRecord

	writeMu   sync.Mutex
	writer    *protocol.Writer
	eventSink func(event string, payload any)

	bgCtx    context.Context
	bgCancel context.CancelFunc
	bgWG     sync.WaitGroup
}

type pluginEntry struct {
	opMu               sync.Mutex
	assetMu            sync.RWMutex
	activeCallApproved bool
	lastUsed           time.Time
	crashes            []time.Time

	source              string
	sourceDir           string
	dir                 string
	revision            int
	enabled             bool
	uninstalled         bool
	folderPath          string
	manifest            plugins.Manifest
	grantedCapabilities []string
	snapshot            pluginSnapshot
	load                protocol.PluginLoadRequest
	storage             *pluginStorage
	schedule            *pluginScheduler
	notify              *pluginNotifier
	folder              *pluginFolder
	worker              *workerClient
}

type appearanceEntry struct {
	opMu        sync.Mutex
	source      string
	sourceDir   string
	dir         string
	revision    int
	enabled     bool
	uninstalled bool
	manifest    plugins.Manifest
	snapshot    pluginSnapshot
}

type toolDetail struct {
	Name        string `json:"name"`
	Title       string `json:"title"`
	Description string `json:"description"`
	Confirm     bool   `json:"confirm"`
	ReadOnly    bool   `json:"readOnly"`
	Surface     string `json:"surface,omitempty"`
}

type pluginSnapshot struct {
	PluginID            string                `json:"pluginId"`
	Name                string                `json:"name"`
	Version             string                `json:"version"`
	Description         string                `json:"description"`
	Icon                string                `json:"icon"`
	Kind                string                `json:"kind"`
	Source              string                `json:"source"`
	Revision            int                   `json:"revision"`
	Enabled             bool                  `json:"enabled"`
	State               string                `json:"state"`
	Capabilities        []string              `json:"capabilities"`
	GrantedCapabilities []string              `json:"grantedCapabilities"`
	PendingCapabilities []string              `json:"pendingCapabilities"`
	FolderPath          string                `json:"folderPath,omitempty"`
	Tools               []string              `json:"tools"`
	ToolDetails         []toolDetail          `json:"toolDetails"`
	View                bool                  `json:"view"`
	Views               []plugins.View        `json:"views"`
	ContextKinds        []plugins.ContextKind `json:"contextKinds"`
	Theme               *plugins.Theme        `json:"theme,omitempty"`
	Error               string                `json:"error,omitempty"`
}

type toolDescriptor struct {
	Name           string          `json:"name"`
	Title          string          `json:"title"`
	Description    string          `json:"description"`
	InputSchema    json.RawMessage `json:"inputSchema"`
	Confirm        bool            `json:"confirm,omitempty"`
	ReadOnly       bool            `json:"readOnly,omitempty"`
	Surface        string          `json:"surface,omitempty"`
	DescriptorHash string          `json:"descriptorHash,omitempty"`
}

type toolEntry struct {
	plugin     *pluginEntry
	workerName string
	schema     *jsonschema.Schema
	confirm    bool
	readOnly   bool
	descriptor toolDescriptor
}

type request struct {
	ID     int64           `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
}

type response struct {
	ID     int64           `json:"id"`
	Result any             `json:"result,omitempty"`
	Error  *protocol.Error `json:"error,omitempty"`
}

type hostEvent struct {
	Event   string `json:"event"`
	Payload any    `json:"payload"`
}

type toolInvocation struct {
	Name                   string          `json:"name"`
	Input                  json.RawMessage `json:"input"`
	Context                json.RawMessage `json:"context"`
	Approved               bool            `json:"approved"`
	RequireReadOnly        bool            `json:"requireReadOnly,omitempty"`
	ExpectedDescriptorHash string          `json:"expectedDescriptorHash,omitempty"`
}

type viewCallParams struct {
	PluginID string          `json:"pluginId"`
	Method   string          `json:"method"`
	Name     string          `json:"name"`
	Input    json.RawMessage `json:"input"`
}

type viewAssetParams struct {
	PluginID  string `json:"pluginId"`
	ViewID    string `json:"viewId"`
	AssetPath string `json:"assetPath"`
}

type setEnabledParams struct {
	PluginID            string `json:"pluginId"`
	Enabled             bool   `json:"enabled"`
	ApproveCapabilities bool   `json:"approveCapabilities"`
}

type setFolderParams struct {
	PluginID   string `json:"pluginId"`
	FolderPath string `json:"folderPath"`
}

type installParams struct {
	SourceDir           string `json:"sourceDir"`
	ApproveCapabilities bool   `json:"approveCapabilities"`
}

type reloadParams struct {
	PluginID  string `json:"pluginId"`
	SourceDir string `json:"sourceDir"`
}

type uninstallParams struct {
	PluginID   string `json:"pluginId"`
	DeleteData bool   `json:"deleteData"`
}

type auditParams struct {
	PluginID string `json:"pluginId"`
	Limit    int    `json:"limit"`
}

type contextSearchParams struct {
	PluginID string `json:"pluginId"`
	Kind     string `json:"kind"`
	Query    string `json:"query"`
	Limit    int    `json:"limit"`
}

type contextResolveParams struct {
	PluginID string `json:"pluginId"`
	Kind     string `json:"kind"`
	ID       string `json:"id"`
}

type contextSuggestParams struct {
	PluginID string `json:"pluginId"`
	Text     string `json:"text"`
}

type contextSearchItem struct {
	PluginID    string          `json:"pluginId"`
	Kind        string          `json:"kind"`
	ID          string          `json:"id"`
	Label       string          `json:"label"`
	Description string          `json:"description"`
	Meta        json.RawMessage `json:"meta,omitempty"`
}

func newHost(pluginsDir, dataDir, disabled, zone string) (*host, error) {
	return newHostWithOptions(pluginsDir, dataDir, disabled, zone, hostOptions{})
}

func newHostWithOptions(pluginsDir, dataDir, disabled, zone string, opts hostOptions) (*host, error) {
	if !filepath.IsAbs(pluginsDir) || !filepath.IsAbs(dataDir) {
		return nil, errors.New("plugin and data directories must be absolute")
	}
	if !protocol.ValidPluginTimeZone(zone) {
		return nil, errors.New("invalid plugin time zone")
	}
	exe, err := os.Executable()
	if err != nil {
		return nil, err
	}
	codec, err := protocol.NewCodec()
	if err != nil {
		return nil, err
	}
	audit, err := newAuditStore(dataDir)
	if err != nil {
		return nil, err
	}
	reg, err := loadRegistry(dataDir)
	if err != nil {
		return nil, err
	}
	installedDir := filepath.Join(dataDir, "installed")
	skipLocalIDs, pendingRecoveryIDs, skipAllLocal := reconcileLifecycleAndCleanups(dataDir, installedDir, &reg)

	scheduleInterval := opts.scheduleInterval
	if scheduleInterval <= 0 {
		scheduleInterval = defaultScheduleInterval
	}
	idleTimeout := opts.idleTimeout
	if idleTimeout <= 0 {
		idleTimeout = defaultIdleTimeout
	}
	nowFn := opts.now
	if nowFn == nil {
		nowFn = time.Now
	}

	disabledMap := make(map[string]bool)
	for _, id := range strings.Split(disabled, ",") {
		trimmed := strings.TrimSpace(id)
		if trimmed != "" {
			disabledMap[trimmed] = true
		}
	}

	bgCtx, bgCancel := context.WithCancel(context.Background())
	h := &host{
		executable:              exe,
		pluginsDir:              pluginsDir,
		dataDir:                 dataDir,
		installedDir:            installedDir,
		disabledIDs:             disabledMap,
		zone:                    zone,
		loc:                     pluginTimeZone(zone),
		codec:                   codec,
		audit:                   audit,
		registry:                reg,
		scheduleInterval:        scheduleInterval,
		idleTimeout:             idleTimeout,
		now:                     nowFn,
		eventSink:               opts.onEvent,
		catalog:                 []toolDescriptor{},
		tools:                   map[string]toolEntry{},
		plugins:                 []*pluginEntry{},
		appearances:             []*appearanceEntry{},
		deferredRegistryRecords: make(map[string]registryRecord),
		bgCtx:                   bgCtx,
		bgCancel:                bgCancel,
	}

	dirs, err := os.ReadDir(pluginsDir)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		bgCancel()
		return nil, fmt.Errorf("read built-in plugins: %w", err)
	}
	for _, dir := range dirs {
		if !dir.IsDir() || strings.HasPrefix(dir.Name(), ".") {
			continue
		}
		pluginDir := filepath.Join(pluginsDir, dir.Name())
		if err := h.loadPluginDir(pluginDir, dir.Name(), "builtin", ""); err != nil {
			bgCancel()
			return nil, fmt.Errorf("load plugin %q: %w", dir.Name(), err)
		}
	}

	if skipAllLocal {
		for id := range h.registry.Plugins {
			pendingRecoveryIDs[id] = true
		}
	} else if localDirs, localReadErr := os.ReadDir(installedDir); localReadErr == nil {
		for _, dir := range localDirs {
			name := dir.Name()
			if !dir.IsDir() || strings.HasPrefix(name, ".") || skipLocalIDs[name] {
				continue
			}
			pluginDir := filepath.Join(installedDir, name)
			rec, hasRec := h.registry.Plugins[name]
			sourceDir := ""
			if hasRec {
				sourceDir = rec.SourceDir
			}
			if err := h.loadPluginDir(pluginDir, name, "local", sourceDir); err != nil {
				continue
			}
		}
	} else if !errors.Is(localReadErr, os.ErrNotExist) {
		for id := range h.registry.Plugins {
			pendingRecoveryIDs[id] = true
		}
	}

	h.mu.Lock()
	for id := range pendingRecoveryIDs {
		if h.findFunctionalLocked(id) != nil || h.findAppearanceLocked(id) != nil {
			continue
		}
		if rec, ok := h.registry.Plugins[id]; ok {
			h.deferredRegistryRecords[id] = rec
		}
	}
	h.rebuildCatalogLocked()
	h.mu.Unlock()
	h.startBackground()
	return h, nil
}

func supportedCapability(capability string) bool {
	switch capability {
	case "storage", "agent.tools", "notify", "schedule", "usage.read", "fs.folder", "context":
		return true
	default:
		return false
	}
}

func computePendingCapabilities(declared, granted []string) []string {
	pending := make([]string, 0)
	for _, capName := range declared {
		if !slices.Contains(granted, capName) {
			pending = append(pending, capName)
		}
	}
	return pending
}

func intersectCapabilities(declared, granted []string) []string {
	out := make([]string, 0, len(granted))
	for _, capName := range declared {
		if slices.Contains(granted, capName) {
			out = append(out, capName)
		}
	}
	return out
}

func (h *host) resolveInitialState(id, source string, manifest plugins.Manifest) (enabled bool, revision int, granted []string, folderPath string) {
	rec, hasRec := h.registry.Plugins[id]
	revision = 1
	if hasRec && rec.Revision > 0 {
		revision = rec.Revision
	}
	if manifest.Kind == "appearance" {
		if h.disabledIDs[id] {
			return false, revision, []string{}, ""
		}
		if hasRec {
			return rec.Enabled, revision, []string{}, ""
		}
		return true, revision, []string{}, ""
	}

	hasFolderCap := slices.Contains(manifest.Capabilities, "fs.folder")
	if hasRec {
		folderPath = rec.FolderPath
		granted = intersectCapabilities(manifest.Capabilities, rec.GrantedCapabilities)
		if source == "builtin" {
			for _, capName := range manifest.Capabilities {
				if capName != "fs.folder" && !slices.Contains(granted, capName) {
					granted = append(granted, capName)
				}
			}
			granted = intersectCapabilities(manifest.Capabilities, granted)
		}
		enabled = rec.Enabled
	} else if source == "builtin" {
		granted = make([]string, 0, len(manifest.Capabilities))
		for _, capName := range manifest.Capabilities {
			if capName != "fs.folder" {
				granted = append(granted, capName)
			}
		}
		enabled = !hasFolderCap
	} else {
		granted = []string{}
		enabled = len(manifest.Capabilities) == 0
	}

	if hasFolderCap && folderPath == "" {
		enabled = false
		granted = slices.DeleteFunc(slices.Clone(granted), func(c string) bool { return c == "fs.folder" })
	}
	if len(computePendingCapabilities(manifest.Capabilities, granted)) > 0 {
		enabled = false
	}
	if h.disabledIDs[id] {
		enabled = false
	}
	return enabled, revision, granted, folderPath
}

func (h *host) loadPluginDir(pluginDir, id, source, sourceDir string) error {
	files := os.DirFS(pluginDir)
	manifest, err := plugins.Validate(files)
	if err != nil {
		return err
	}
	if manifest.ID != id {
		return errors.New("directory must match plugin id")
	}
	enabled, revision, granted, folderPath := h.resolveInitialState(id, source, manifest)
	if manifest.Kind == "appearance" {
		app := buildAppearanceEntry(source, sourceDir, pluginDir, revision, enabled, manifest)
		h.appearances = append(h.appearances, app)
		return nil
	}
	for _, capability := range manifest.Capabilities {
		if !supportedCapability(capability) {
			return fmt.Errorf("unsupported capability %q", capability)
		}
	}
	entry, err := h.buildFunctionalEntry(files, pluginDir, source, sourceDir, revision, enabled, granted, folderPath, manifest)
	if err != nil {
		return err
	}
	h.plugins = append(h.plugins, entry)
	return nil
}

func buildAppearanceEntry(source, sourceDir, dir string, revision int, enabled bool, manifest plugins.Manifest) *appearanceEntry {
	state := "stopped"
	if enabled {
		state = "ready"
	}
	return &appearanceEntry{
		source:    source,
		sourceDir: sourceDir,
		dir:       dir,
		revision:  revision,
		enabled:   enabled,
		manifest:  manifest,
		snapshot: pluginSnapshot{
			PluginID:            manifest.ID,
			Name:                manifest.Name,
			Version:             manifest.Version,
			Description:         manifest.Description,
			Icon:                manifest.Icon,
			Kind:                manifest.Kind,
			Source:              source,
			Revision:            revision,
			Enabled:             enabled,
			State:               state,
			Capabilities:        []string{},
			GrantedCapabilities: []string{},
			PendingCapabilities: []string{},
			Tools:               []string{},
			ToolDetails:         []toolDetail{},
			View:                false,
			Views:               []plugins.View{},
			ContextKinds:        []plugins.ContextKind{},
			Theme:               manifest.Contributes.Theme,
		},
	}
}

func (h *host) buildFunctionalEntry(files fs.FS, pluginDir, source, sourceDir string, revision int, enabled bool, granted []string, folderPath string, manifest plugins.Manifest) (*pluginEntry, error) {
	workerFiles, err := collectWorkerFiles(files)
	if err != nil {
		return nil, err
	}
	entry := &pluginEntry{
		source:              source,
		sourceDir:           sourceDir,
		dir:                 pluginDir,
		revision:            revision,
		enabled:             enabled,
		folderPath:          folderPath,
		manifest:            manifest,
		grantedCapabilities: slices.Clone(granted),
		load: protocol.PluginLoadRequest{
			PluginID:     manifest.ID,
			API:          manifest.API,
			Entry:        manifest.Worker,
			Files:        workerFiles,
			Capabilities: slices.Clone(granted),
			TimeZone:     h.zone,
			View:         len(manifest.Contributes.Views) > 0,
			Schedule:     slices.Contains(granted, "schedule"),
			Context:      slices.Contains(granted, "context"),
			Tools:        []string{},
		},
	}
	for _, tool := range manifest.Contributes.Tools {
		entry.load.Tools = append(entry.load.Tools, tool.Name)
	}
	if slices.Contains(manifest.Capabilities, "storage") {
		entry.storage = &pluginStorage{filename: filepath.Join(h.dataDir, manifest.ID, "storage.json")}
	}
	if slices.Contains(manifest.Capabilities, "schedule") {
		entry.schedule = newPluginScheduler(h.dataDir, manifest.ID)
	}
	if slices.Contains(manifest.Capabilities, "notify") {
		entry.notify = newPluginNotifier(manifest.ID, h.now, h.emitEvent, h.audit)
	}
	if slices.Contains(manifest.Capabilities, "fs.folder") {
		entry.folder = newPluginFolder(folderPath)
	}
	h.syncEntrySnapshotLocked(entry, "stopped", "")
	return entry, nil
}

func collectWorkerFiles(files fs.FS) ([]protocol.PluginFile, error) {
	result := []protocol.PluginFile{}
	var size int
	err := fs.WalkDir(files, ".", func(name string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() || strings.HasPrefix(name, "ui/") || !slices.Contains([]string{".js", ".mjs", ".ts"}, path.Ext(name)) {
			return nil
		}
		data, err := fs.ReadFile(files, name)
		if err != nil {
			return err
		}
		size += len(data)
		if len(result) >= 256 || size > 4<<20 {
			return errors.New("worker sources exceed 256 files or 4 MiB")
		}
		result = append(result, protocol.PluginFile{Path: name, Text: string(data)})
		return nil
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

func (h *host) syncEntrySnapshotLocked(entry *pluginEntry, state, errMsg string) {
	m := entry.manifest
	caps := append([]string{}, m.Capabilities...)
	if caps == nil {
		caps = []string{}
	}
	granted := append([]string{}, entry.grantedCapabilities...)
	if granted == nil {
		granted = []string{}
	}
	pending := computePendingCapabilities(caps, granted)

	toolNames := make([]string, 0, len(m.Contributes.Tools))
	toolDetails := make([]toolDetail, 0, len(m.Contributes.Tools))
	for _, tool := range m.Contributes.Tools {
		qname := strings.ReplaceAll(m.ID, "-", "_") + "__" + tool.Name
		toolNames = append(toolNames, qname)
		toolDetails = append(toolDetails, toolDetail{
			Name:        qname,
			Title:       tool.Title,
			Description: tool.Description,
			Confirm:     tool.Confirm,
			ReadOnly:    tool.ReadOnly,
			Surface:     tool.Surface,
		})
	}
	views := append([]plugins.View{}, m.Contributes.Views...)
	if views == nil {
		views = []plugins.View{}
	}
	contextKinds := append([]plugins.ContextKind{}, m.Contributes.ContextKinds...)
	if contextKinds == nil {
		contextKinds = []plugins.ContextKind{}
	}

	entry.load.Capabilities = slices.Clone(granted)
	entry.load.Schedule = slices.Contains(granted, "schedule")
	entry.load.Context = slices.Contains(granted, "context")
	entry.load.View = len(views) > 0

	entry.snapshot = pluginSnapshot{
		PluginID:            m.ID,
		Name:                m.Name,
		Version:             m.Version,
		Description:         m.Description,
		Icon:                m.Icon,
		Kind:                m.Kind,
		Source:              entry.source,
		Revision:            entry.revision,
		Enabled:             entry.enabled,
		State:               state,
		Capabilities:        caps,
		GrantedCapabilities: granted,
		PendingCapabilities: pending,
		FolderPath:          entry.folderPath,
		Tools:               toolNames,
		ToolDetails:         toolDetails,
		View:                len(views) > 0,
		Views:               views,
		ContextKinds:        contextKinds,
		Error:               errMsg,
	}
}

func computeToolDescriptorHash(plugin *pluginEntry, tool plugins.Tool, qname string) string {
	type fileDigest struct {
		Path   string `json:"path"`
		Source string `json:"source"`
	}
	files := make([]fileDigest, 0, len(plugin.load.Files))
	for _, f := range plugin.load.Files {
		files = append(files, fileDigest{Path: f.Path, Source: f.Text})
	}
	slices.SortFunc(files, func(a, b fileDigest) int {
		return cmp.Compare(a.Path, b.Path)
	})
	manifestCaps := slices.Clone(plugin.manifest.Capabilities)
	slices.Sort(manifestCaps)
	grantedCaps := slices.Clone(plugin.grantedCapabilities)
	slices.Sort(grantedCaps)
	var canonicalSchema any
	_ = json.Unmarshal(tool.InputSchema, &canonicalSchema)
	payload, _ := json.Marshal(map[string]any{
		"pluginId":            plugin.manifest.ID,
		"revision":            plugin.revision,
		"version":             plugin.manifest.Version,
		"api":                 plugin.manifest.API,
		"worker":              plugin.manifest.Worker,
		"entry":               plugin.load.Entry,
		"capabilities":        manifestCaps,
		"grantedCapabilities": grantedCaps,
		"folderPath":          plugin.folderPath,
		"qname":               qname,
		"workerName":          tool.Name,
		"title":               tool.Title,
		"description":         tool.Description,
		"confirm":             tool.Confirm,
		"readOnly":            tool.ReadOnly,
		"surface":             tool.Surface,
		"inputSchema":         canonicalSchema,
		"files":               files,
	})
	sum := sha256.Sum256(payload)
	return hex.EncodeToString(sum[:])
}

func (h *host) rebuildCatalogLocked() {
	catalog := make([]toolDescriptor, 0)
	tools := make(map[string]toolEntry)
	for _, plugin := range h.plugins {
		hasAgentTools := slices.Contains(plugin.grantedCapabilities, "agent.tools")
		for _, tool := range plugin.manifest.Contributes.Tools {
			if len(catalog) >= 128 {
				break
			}
			qname := strings.ReplaceAll(plugin.manifest.ID, "-", "_") + "__" + tool.Name
			schema, err := compileInputSchema(qname, tool.InputSchema)
			if err != nil {
				continue
			}
			desc := toolDescriptor{
				Name:           qname,
				Title:          tool.Title,
				Description:    tool.Description,
				InputSchema:    tool.InputSchema,
				Confirm:        tool.Confirm,
				ReadOnly:       tool.ReadOnly,
				Surface:        tool.Surface,
				DescriptorHash: computeToolDescriptorHash(plugin, tool, qname),
			}
			tools[qname] = toolEntry{
				plugin:     plugin,
				workerName: tool.Name,
				schema:     schema,
				confirm:    tool.Confirm,
				readOnly:   tool.ReadOnly,
				descriptor: desc,
			}
			if plugin.enabled && hasAgentTools && plugin.snapshot.State != "failed" {
				catalog = append(catalog, desc)
			}
		}
	}
	h.catalog = catalog
	h.tools = tools
}

func (h *host) saveRegistryCommitLocked() (bool, error) {
	next := registryFile{
		Plugins:              make(map[string]registryRecord, len(h.plugins)+len(h.appearances)+len(h.deferredRegistryRecords)),
		LastCommittedOp:      h.registry.LastCommittedOp,
		CommittedOps:         slices.Clone(h.registry.CommittedOps),
		SupersededPackageOps: slices.Clone(h.registry.SupersededPackageOps),
		CommittedCleanups:    slices.Clone(h.registry.CommittedCleanups),
		PendingCleanups:      slices.Clone(h.registry.PendingCleanups),
		PendingQuarantines:   slices.Clone(h.registry.PendingQuarantines),
	}
	for _, p := range h.plugins {
		next.Plugins[p.manifest.ID] = registryRecord{
			PluginID:            p.manifest.ID,
			Source:              p.source,
			SourceDir:           p.sourceDir,
			Enabled:             p.enabled,
			Revision:            p.revision,
			GrantedCapabilities: append([]string{}, p.grantedCapabilities...),
			FolderPath:          p.folderPath,
		}
	}
	for _, a := range h.appearances {
		next.Plugins[a.manifest.ID] = registryRecord{
			PluginID:            a.manifest.ID,
			Source:              a.source,
			SourceDir:           a.sourceDir,
			Enabled:             a.enabled,
			Revision:            a.revision,
			GrantedCapabilities: []string{},
		}
	}
	for id, rec := range h.deferredRegistryRecords {
		if _, exists := next.Plugins[id]; !exists {
			next.Plugins[id] = rec
		}
	}
	renamed, syncErr := saveRegistryWithSync(h.dataDir, next)
	if !renamed {
		return false, syncErr
	}
	h.registry = next
	return syncErr == nil, nil
}

func (h *host) saveRegistryLocked() error {
	_, err := h.saveRegistryCommitLocked()
	return err
}

func (h *host) isTxDataCommittedLocked(tx lifecycleTx) bool {
	if h.registry.LastCommittedOp == tx.OpID || slices.Contains(h.registry.CommittedOps, tx.OpID) {
		return true
	}
	if tx.DataTrash != "" && (slices.Contains(h.registry.CommittedCleanups, tx.DataTrash) || slices.Contains(h.registry.PendingCleanups, tx.DataTrash)) {
		return true
	}
	if tx.LegacyTrash != "" && (slices.Contains(h.registry.CommittedCleanups, tx.LegacyTrash) || slices.Contains(h.registry.PendingCleanups, tx.LegacyTrash)) {
		return true
	}
	return false
}

func (h *host) committedDataOpsLocked(txs []lifecycleTx) map[string]bool {
	committed := make(map[string]bool, len(txs))
	for _, tx := range txs {
		if h.isTxDataCommittedLocked(tx) {
			committed[tx.OpID] = true
		}
	}
	return committed
}

func (h *host) restoreRetainedDataBeforeExpose(txs []lifecycleTx, committedDataOps map[string]bool) (bool, error) {
	restoredAny := false
	for _, oldTx := range txs {
		if !oldTx.hasDataBackup() || committedDataOps[oldTx.OpID] {
			continue
		}
		ok, moved := restoreRetainedDataBackup(oldTx)
		if moved {
			restoredAny = true
		}
		if !ok {
			return restoredAny, errors.New("retained plugin data backup could not be restored")
		}
	}
	return restoredAny, nil
}

func (h *host) recordCommittedOpLocked(opID string, trashPaths []string, superseded []lifecycleTx, allowDataDelete bool) {
	if h.registry.LastCommittedOp != "" && !slices.Contains(h.registry.CommittedOps, h.registry.LastCommittedOp) {
		h.registry.CommittedOps = append(h.registry.CommittedOps, h.registry.LastCommittedOp)
	}
	h.registry.LastCommittedOp = opID
	if opID != "" && !slices.Contains(h.registry.CommittedOps, opID) {
		h.registry.CommittedOps = append(h.registry.CommittedOps, opID)
	}
	addCommittedTrash := func(tp string) {
		if tp == "" {
			return
		}
		if !slices.Contains(h.registry.CommittedCleanups, tp) {
			h.registry.CommittedCleanups = append(h.registry.CommittedCleanups, tp)
		}
		if idx := slices.Index(h.registry.PendingCleanups, tp); idx >= 0 {
			h.registry.PendingCleanups = slices.Delete(h.registry.PendingCleanups, idx, idx+1)
		}
	}
	for _, tp := range trashPaths {
		addCommittedTrash(tp)
	}
	for _, oldTx := range superseded {
		if allowDataDelete || !oldTx.hasDataBackup() || h.isTxDataCommittedLocked(oldTx) {
			if oldTx.OpID != "" && !slices.Contains(h.registry.CommittedOps, oldTx.OpID) {
				h.registry.CommittedOps = append(h.registry.CommittedOps, oldTx.OpID)
			}
			for _, tp := range oldTx.trashPaths() {
				addCommittedTrash(tp)
			}
			continue
		}
		if oldTx.OpID != "" && !slices.Contains(h.registry.SupersededPackageOps, oldTx.OpID) {
			h.registry.SupersededPackageOps = append(h.registry.SupersededPackageOps, oldTx.OpID)
		}
		for _, tp := range oldTx.packageTrashPaths() {
			addCommittedTrash(tp)
		}
	}
}

func (h *host) finishCommittedLifecycle(removedOps, doneTrash []string) {
	if len(removedOps) == 0 && len(doneTrash) == 0 {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	changed := false
	prevLastOp := h.registry.LastCommittedOp
	prevOps := slices.Clone(h.registry.CommittedOps)
	prevSupersededPkgOps := slices.Clone(h.registry.SupersededPackageOps)
	prevCommittedCleanups := slices.Clone(h.registry.CommittedCleanups)
	prevCleanups := slices.Clone(h.registry.PendingCleanups)

	if len(removedOps) > 0 {
		if h.registry.LastCommittedOp != "" && slices.Contains(removedOps, h.registry.LastCommittedOp) {
			h.registry.LastCommittedOp = ""
			changed = true
		}
		if len(h.registry.CommittedOps) > 0 {
			remainingOps := make([]string, 0, len(h.registry.CommittedOps))
			for _, opID := range h.registry.CommittedOps {
				if slices.Contains(removedOps, opID) {
					changed = true
					continue
				}
				remainingOps = append(remainingOps, opID)
			}
			h.registry.CommittedOps = remainingOps
		}
		if len(h.registry.SupersededPackageOps) > 0 {
			remainingPkgOps := make([]string, 0, len(h.registry.SupersededPackageOps))
			for _, opID := range h.registry.SupersededPackageOps {
				if slices.Contains(removedOps, opID) {
					changed = true
					continue
				}
				remainingPkgOps = append(remainingPkgOps, opID)
			}
			h.registry.SupersededPackageOps = remainingPkgOps
		}
	}
	if len(doneTrash) > 0 && len(h.registry.CommittedCleanups) > 0 {
		remainingCommitted := make([]string, 0, len(h.registry.CommittedCleanups))
		for _, p := range h.registry.CommittedCleanups {
			if slices.Contains(doneTrash, p) {
				changed = true
				continue
			}
			remainingCommitted = append(remainingCommitted, p)
		}
		h.registry.CommittedCleanups = remainingCommitted
	}
	if len(doneTrash) > 0 && len(h.registry.PendingCleanups) > 0 {
		remainingCleanups := make([]string, 0, len(h.registry.PendingCleanups))
		for _, p := range h.registry.PendingCleanups {
			if slices.Contains(doneTrash, p) {
				changed = true
				continue
			}
			remainingCleanups = append(remainingCleanups, p)
		}
		h.registry.PendingCleanups = remainingCleanups
	}
	if !changed {
		return
	}
	if err := h.saveRegistryLocked(); err != nil {
		h.registry.LastCommittedOp = prevLastOp
		h.registry.CommittedOps = prevOps
		h.registry.SupersededPackageOps = prevSupersededPkgOps
		h.registry.CommittedCleanups = prevCommittedCleanups
		h.registry.PendingCleanups = prevCleanups
	}
}

func (h *host) cleanupSupersededTxs(superseded []lifecycleTx, allowDataDelete bool, committedDataOps map[string]bool) ([]string, []string, error) {
	var removedOps []string
	var doneTrash []string
	var errs []error
	for _, oldTx := range superseded {
		if allowDataDelete || !oldTx.hasDataBackup() || committedDataOps[oldTx.OpID] {
			if removeLifecycleTx(h.dataDir, oldTx.OpID) == nil {
				removedOps = append(removedOps, oldTx.OpID)
			}
			for _, tp := range oldTx.trashPaths() {
				if err := removeDirForce(tp); err != nil {
					errs = append(errs, err)
				} else {
					doneTrash = append(doneTrash, tp)
				}
			}
			continue
		}
		for _, tp := range oldTx.packageTrashPaths() {
			if err := removeDirForce(tp); err != nil {
				errs = append(errs, err)
			} else {
				doneTrash = append(doneTrash, tp)
			}
		}
		if restored, _ := restoreRetainedDataBackup(oldTx); restored {
			if syncDir(h.dataDir) == nil && syncDir(h.installedDir) == nil {
				if removeLifecycleTx(h.dataDir, oldTx.OpID) == nil {
					removedOps = append(removedOps, oldTx.OpID)
				}
			}
		}
	}
	return removedOps, doneTrash, errors.Join(errs...)
}

func (h *host) snapshotsLocked() []pluginSnapshot {
	result := make([]pluginSnapshot, 0, len(h.plugins)+len(h.appearances))
	for _, p := range h.plugins {
		result = append(result, p.snapshot)
	}
	for _, a := range h.appearances {
		result = append(result, a.snapshot)
	}
	return result
}

func (h *host) emitEvent(event string, payload any) {
	h.writeMu.Lock()
	writer := h.writer
	sink := h.eventSink
	h.writeMu.Unlock()

	if sink != nil {
		sink(event, payload)
	}
	if writer != nil {
		data, err := json.Marshal(hostEvent{Event: event, Payload: payload})
		if err == nil {
			_ = writer.WriteFrame(h.bgCtx, data)
		}
	}
}

func (h *host) emitCurrentSnapshot() {
	h.snapshotMu.Lock()
	h.mu.Lock()
	snapshots := h.snapshotsLocked()
	h.mu.Unlock()
	h.emitEvent("server.snapshotChanged", map[string]any{"plugins": snapshots})
	h.snapshotMu.Unlock()
}

func (h *host) handleViewsNotify(pluginID string, params json.RawMessage) ([]byte, *protocol.Error) {
	args, ok := arguments(params, 0, 1)
	if !ok {
		return nil, failure(protocol.CodeSchemaInvalid, "")
	}
	payload := map[string]any{"pluginId": pluginID}
	if len(args) == 1 && string(args[0]) != "null" {
		payload["payload"] = args[0]
	}
	h.emitEvent("server.viewsNotify", payload)
	return resultJSON(map[string]any{"ok": true})
}

type offlineSchemaLoader struct{}

func (offlineSchemaLoader) Load(ref string) (any, error) {
	return nil, fmt.Errorf("external schema reference %q is unsupported", ref)
}

func compileInputSchema(name string, raw json.RawMessage) (*jsonschema.Schema, error) {
	schema, err := jsonschema.UnmarshalJSON(bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	compiler := jsonschema.NewCompiler()
	compiler.DefaultDraft(jsonschema.Draft2020)
	compiler.UseLoader(offlineSchemaLoader{})
	uri := "urn:xtwork:plugin-tool:" + name
	if err := compiler.AddResource(uri, schema); err != nil {
		return nil, err
	}
	return compiler.Compile(uri)
}

func (h *host) startBackground() {
	h.bgWG.Add(2)
	go h.scheduleLoop()
	go h.idleLoop()
}

func (h *host) scheduleLoop() {
	defer h.bgWG.Done()
	ticker := time.NewTicker(h.scheduleInterval)
	defer ticker.Stop()
	for {
		select {
		case <-h.bgCtx.Done():
			return
		case <-ticker.C:
			h.dispatchDueSchedules(h.bgCtx, &h.bgWG, false)
		}
	}
}

func (h *host) runSchedules(ctx context.Context) {
	var wg sync.WaitGroup
	h.dispatchDueSchedules(ctx, &wg, true)
}

func (h *host) dispatchDueSchedules(ctx context.Context, wg *sync.WaitGroup, wait bool) {
	h.mu.Lock()
	candidates := make([]*pluginEntry, 0, len(h.plugins))
	for _, p := range h.plugins {
		if p.enabled && p.snapshot.State != "failed" && p.schedule != nil && slices.Contains(p.grantedCapabilities, "schedule") {
			candidates = append(candidates, p)
		}
	}
	h.mu.Unlock()

	now := h.now()
	for _, p := range candidates {
		if ctx.Err() != nil {
			break
		}
		if !p.opMu.TryLock() {
			continue
		}
		wg.Add(1)
		go func(entry *pluginEntry) {
			defer wg.Done()
			defer entry.opMu.Unlock()
			h.mu.Lock()
			eligible := !entry.uninstalled &&
				h.findFunctionalLocked(entry.manifest.ID) == entry &&
				entry.enabled &&
				entry.snapshot.State != "failed" &&
				entry.schedule != nil &&
				slices.Contains(entry.grantedCapabilities, "schedule")
			pluginID := entry.manifest.ID
			sched := entry.schedule
			h.mu.Unlock()
			if !eligible {
				return
			}
			due := sched.takeDue(now, h.loc)
			for _, item := range due {
				if ctx.Err() != nil {
					return
				}
				input := item.Payload
				if len(input) == 0 {
					input = json.RawMessage("null")
				}
				_, perr := h.invokePluginLocked(ctx, entry, protocol.PluginInvokeRequest{
					Kind:  "schedule",
					Name:  item.ID,
					Input: input,
				}, false)
				rec := auditRecord{
					TS:       h.now().UTC().Format(time.RFC3339Nano),
					PluginID: pluginID,
					Kind:     "schedule",
					Name:     item.ID,
					OK:       perr == nil,
				}
				if perr != nil {
					rec.Error = string(perr.Code)
				}
				h.audit.record(rec)
			}
		}(p)
	}
	if wait {
		wg.Wait()
	}
}

func (h *host) idleLoop() {
	defer h.bgWG.Done()
	interval := min(h.idleTimeout/2, 30*time.Second)
	if interval < 10*time.Millisecond {
		interval = 10 * time.Millisecond
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-h.bgCtx.Done():
			return
		case <-ticker.C:
			h.evictIdleWorkers()
		}
	}
}

func (h *host) evictIdleWorkers() {
	h.mu.Lock()
	pluginsSnapshot := append([]*pluginEntry(nil), h.plugins...)
	h.mu.Unlock()

	now := h.now()
	for _, p := range pluginsSnapshot {
		if !p.opMu.TryLock() {
			continue
		}
		var toClose *workerClient
		h.mu.Lock()
		if p.worker != nil && !p.lastUsed.IsZero() && now.Sub(p.lastUsed) >= h.idleTimeout {
			toClose = p.worker
			p.worker = nil
			if p.snapshot.State != "failed" {
				p.snapshot.State = "stopped"
			}
		}
		h.mu.Unlock()
		if toClose != nil {
			toClose.close()
		}
		p.opMu.Unlock()
	}
}

func (h *host) close() {
	h.bgCancel()
	h.bgWG.Wait()

	h.mu.Lock()
	pluginsList := append([]*pluginEntry(nil), h.plugins...)
	h.mu.Unlock()

	for _, p := range pluginsList {
		p.opMu.Lock()
		h.mu.Lock()
		w := p.worker
		p.worker = nil
		if p.snapshot.State != "failed" {
			p.snapshot.State = "stopped"
		}
		h.mu.Unlock()
		if w != nil {
			w.close()
		}
		p.opMu.Unlock()
	}
}

func (h *host) serve(ctx context.Context, input io.Reader, output io.Writer) error {
	reader := protocol.NewReader(input)
	writer := protocol.NewWriter(output)

	h.writeMu.Lock()
	h.writer = writer
	h.writeMu.Unlock()
	defer func() {
		h.writeMu.Lock()
		h.writer = nil
		h.writeMu.Unlock()
	}()

	sem := make(chan struct{}, 64)
	var wg sync.WaitGroup
	defer wg.Wait()

	for {
		line, err := reader.ReadFrame(ctx)
		if errors.Is(err, io.EOF) || ctx.Err() != nil {
			return nil
		}
		if err != nil {
			return err
		}
		var req request
		if err := json.Unmarshal(line, &req); err != nil {
			return err
		}
		select {
		case sem <- struct{}{}:
		case <-ctx.Done():
			return nil
		}
		wg.Add(1)
		go func(r request) {
			defer wg.Done()
			defer func() { <-sem }()
			resp := h.dispatch(ctx, r)
			data, err := json.Marshal(resp)
			if err != nil {
				return
			}
			_ = writer.WriteFrame(ctx, data)
		}(req)
	}
}

func (h *host) dispatch(ctx context.Context, req request) response {
	resp := response{ID: req.ID}
	switch req.Method {
	case "plugins.list":
		h.mu.Lock()
		resp.Result = h.snapshotsLocked()
		h.mu.Unlock()
	case "plugins.setEnabled":
		var params setEnabledParams
		if len(req.Params) > protocol.PluginPayloadLimit || json.Unmarshal(req.Params, &params) != nil || params.PluginID == "" {
			resp.Error = wireError(protocol.CodeSchemaInvalid)
			return resp
		}
		resp.Result, resp.Error = h.setEnabled(params)
	case "plugins.setFolder":
		var params setFolderParams
		if len(req.Params) > protocol.PluginPayloadLimit || json.Unmarshal(req.Params, &params) != nil || params.PluginID == "" {
			resp.Error = wireError(protocol.CodeSchemaInvalid)
			return resp
		}
		resp.Result, resp.Error = h.setFolder(params)
	case "plugins.install":
		var params installParams
		if len(req.Params) > protocol.PluginPayloadLimit || json.Unmarshal(req.Params, &params) != nil || params.SourceDir == "" {
			resp.Error = wireError(protocol.CodeSchemaInvalid)
			return resp
		}
		resp.Result, resp.Error = h.installPlugin(params)
	case "plugins.reload":
		var params reloadParams
		if len(req.Params) > protocol.PluginPayloadLimit || json.Unmarshal(req.Params, &params) != nil || params.PluginID == "" {
			resp.Error = wireError(protocol.CodeSchemaInvalid)
			return resp
		}
		resp.Result, resp.Error = h.reloadPlugin(params)
	case "plugins.uninstall":
		var params uninstallParams
		if len(req.Params) > protocol.PluginPayloadLimit || json.Unmarshal(req.Params, &params) != nil || params.PluginID == "" {
			resp.Error = wireError(protocol.CodeSchemaInvalid)
			return resp
		}
		resp.Result, resp.Error = h.uninstallPlugin(params)
	case "plugins.audit":
		var params auditParams
		if len(req.Params) > protocol.PluginPayloadLimit || (len(req.Params) > 0 && json.Unmarshal(req.Params, &params) != nil) {
			resp.Error = wireError(protocol.CodeSchemaInvalid)
			return resp
		}
		resp.Result = h.audit.query(params.PluginID, params.Limit)
	case "tools.list":
		h.mu.Lock()
		resp.Result = append([]toolDescriptor(nil), h.catalog...)
		h.mu.Unlock()
	case "tools.invoke":
		resp.Result, resp.Error = h.dispatchToolInvoke(ctx, req.Params)
	case "views.call":
		resp.Result, resp.Error = h.dispatchViewCall(ctx, req.Params)
	case "views.asset":
		var params viewAssetParams
		if len(req.Params) > protocol.PluginPayloadLimit || json.Unmarshal(req.Params, &params) != nil || params.PluginID == "" || params.ViewID == "" {
			resp.Error = wireError(protocol.CodeSchemaInvalid)
			return resp
		}
		resp.Result, resp.Error = h.getViewAsset(params)
	case "context.search":
		var params contextSearchParams
		if len(req.Params) > protocol.PluginPayloadLimit || json.Unmarshal(req.Params, &params) != nil {
			resp.Error = wireError(protocol.CodeSchemaInvalid)
			return resp
		}
		resp.Result, resp.Error = h.contextSearch(ctx, params)
	case "context.resolve":
		var params contextResolveParams
		if len(req.Params) > protocol.PluginPayloadLimit || json.Unmarshal(req.Params, &params) != nil || params.PluginID == "" || params.ID == "" {
			resp.Error = wireError(protocol.CodeSchemaInvalid)
			return resp
		}
		resp.Result, resp.Error = h.contextResolve(ctx, params)
	case "context.suggest":
		var params contextSuggestParams
		if len(req.Params) > protocol.PluginPayloadLimit || json.Unmarshal(req.Params, &params) != nil {
			resp.Error = wireError(protocol.CodeSchemaInvalid)
			return resp
		}
		resp.Result, resp.Error = h.contextSuggest(ctx, params)
	default:
		resp.Error = wireError(protocol.CodeMethodNotSupported)
	}
	return resp
}

func (h *host) findFunctionalLocked(id string) *pluginEntry {
	for _, p := range h.plugins {
		if p.manifest.ID == id {
			return p
		}
	}
	return nil
}

func (h *host) findAppearanceLocked(id string) *appearanceEntry {
	for _, a := range h.appearances {
		if a.manifest.ID == id {
			return a
		}
	}
	return nil
}

func (h *host) setEnabled(params setEnabledParams) (any, *protocol.Error) {
	h.mu.Lock()
	p := h.findFunctionalLocked(params.PluginID)
	app := h.findAppearanceLocked(params.PluginID)
	h.mu.Unlock()

	if p == nil && app != nil {
		app.opMu.Lock()
		defer app.opMu.Unlock()

		h.mu.Lock()
		if app.uninstalled || h.findAppearanceLocked(params.PluginID) != app {
			h.mu.Unlock()
			return nil, wireError(protocol.CodePathUnresolved)
		}
		prevEnabled := app.enabled
		prevSnapshot := app.snapshot
		app.enabled = params.Enabled
		app.snapshot.Enabled = params.Enabled
		if params.Enabled {
			app.snapshot.State = "ready"
		} else {
			app.snapshot.State = "stopped"
		}
		durable, saveErr := h.saveRegistryCommitLocked()
		if saveErr != nil {
			app.enabled = prevEnabled
			app.snapshot = prevSnapshot
			h.mu.Unlock()
			return nil, failure(protocol.CodeInternalError, "registry_save_failed")
		}
		snap := app.snapshot
		h.mu.Unlock()
		h.emitCurrentSnapshot()
		if !durable {
			return nil, failure(protocol.CodeInternalError, "registry_sync_failed")
		}
		return snap, nil
	}

	if p == nil {
		return nil, wireError(protocol.CodePathUnresolved)
	}

	p.opMu.Lock()
	defer p.opMu.Unlock()

	var toClose *workerClient
	h.mu.Lock()
	if p.uninstalled || h.findFunctionalLocked(params.PluginID) != p {
		h.mu.Unlock()
		return nil, wireError(protocol.CodePathUnresolved)
	}
	if !params.Enabled {
		prevEnabled := p.enabled
		prevCrashes := p.crashes
		prevSnapshot := p.snapshot
		prevLoadCaps := slices.Clone(p.load.Capabilities)
		prevLoadSchedule := p.load.Schedule
		prevLoadContext := p.load.Context
		prevLoadView := p.load.View
		p.enabled = false
		p.crashes = nil
		h.syncEntrySnapshotLocked(p, "stopped", "")
		durable, saveErr := h.saveRegistryCommitLocked()
		if saveErr != nil {
			p.enabled = prevEnabled
			p.crashes = prevCrashes
			p.load.Capabilities = prevLoadCaps
			p.load.Schedule = prevLoadSchedule
			p.load.Context = prevLoadContext
			p.load.View = prevLoadView
			p.snapshot = prevSnapshot
			h.rebuildCatalogLocked()
			h.mu.Unlock()
			return nil, failure(protocol.CodeInternalError, "registry_save_failed")
		}
		if p.worker != nil {
			toClose = p.worker
			p.worker = nil
		}
		snap := p.snapshot
		h.rebuildCatalogLocked()
		h.mu.Unlock()
		if toClose != nil {
			toClose.close()
		}
		h.emitCurrentSnapshot()
		if !durable {
			return nil, failure(protocol.CodeInternalError, "registry_sync_failed")
		}
		return snap, nil
	}

	prevEnabled := p.enabled
	prevCrashes := p.crashes
	prevGranted := slices.Clone(p.grantedCapabilities)
	prevSnapshot := p.snapshot
	prevLoadCaps := slices.Clone(p.load.Capabilities)
	prevLoadSchedule := p.load.Schedule
	prevLoadContext := p.load.Context
	prevLoadView := p.load.View

	pendingAll := computePendingCapabilities(p.manifest.Capabilities, p.grantedCapabilities)
	pendingNonFolder := make([]string, 0, len(pendingAll))
	for _, capName := range pendingAll {
		if capName != "fs.folder" {
			pendingNonFolder = append(pendingNonFolder, capName)
		}
	}
	if len(pendingNonFolder) > 0 {
		if !params.ApproveCapabilities {
			err := wireError(protocol.CodeCapabilitiesChanged)
			err.Message = "Plugin capabilities require approval."
			err.Details = map[string]any{"pendingCapabilities": pendingAll}
			h.mu.Unlock()
			return nil, err
		}
		for _, capName := range pendingNonFolder {
			if !slices.Contains(p.grantedCapabilities, capName) {
				p.grantedCapabilities = append(p.grantedCapabilities, capName)
			}
		}
		p.grantedCapabilities = intersectCapabilities(p.manifest.Capabilities, p.grantedCapabilities)
	}

	hasFolderCap := slices.Contains(p.manifest.Capabilities, "fs.folder")
	if hasFolderCap && (p.folderPath == "" || !slices.Contains(p.grantedCapabilities, "fs.folder")) {
		h.syncEntrySnapshotLocked(p, p.snapshot.State, p.snapshot.Error)
		durable, saveErr := h.saveRegistryCommitLocked()
		if saveErr != nil {
			p.grantedCapabilities = prevGranted
			p.load.Capabilities = prevLoadCaps
			p.load.Schedule = prevLoadSchedule
			p.load.Context = prevLoadContext
			p.load.View = prevLoadView
			p.snapshot = prevSnapshot
			h.mu.Unlock()
			return nil, failure(protocol.CodeInternalError, "registry_save_failed")
		}
		h.mu.Unlock()
		h.emitCurrentSnapshot()
		if !durable {
			return nil, failure(protocol.CodeInternalError, "registry_sync_failed")
		}
		return nil, wireError(protocol.CodeFolderNotSelected)
	}

	p.enabled = true
	p.crashes = nil
	state := "stopped"
	if p.worker != nil {
		state = "running"
	}
	h.syncEntrySnapshotLocked(p, state, "")
	durable, saveErr := h.saveRegistryCommitLocked()
	if saveErr != nil {
		p.enabled = prevEnabled
		p.crashes = prevCrashes
		p.grantedCapabilities = prevGranted
		p.load.Capabilities = prevLoadCaps
		p.load.Schedule = prevLoadSchedule
		p.load.Context = prevLoadContext
		p.load.View = prevLoadView
		p.snapshot = prevSnapshot
		h.rebuildCatalogLocked()
		h.mu.Unlock()
		return nil, failure(protocol.CodeInternalError, "registry_save_failed")
	}
	snap := p.snapshot
	h.rebuildCatalogLocked()
	h.mu.Unlock()

	h.emitCurrentSnapshot()
	if !durable {
		return nil, failure(protocol.CodeInternalError, "registry_sync_failed")
	}
	return snap, nil
}

func (h *host) setFolder(params setFolderParams) (any, *protocol.Error) {
	h.mu.Lock()
	p := h.findFunctionalLocked(params.PluginID)
	if p == nil {
		h.mu.Unlock()
		return nil, wireError(protocol.CodePathUnresolved)
	}
	hasFolderCap := slices.Contains(p.manifest.Capabilities, "fs.folder")
	h.mu.Unlock()
	if !hasFolderCap {
		return nil, wireError(protocol.CodeCapabilityDenied)
	}

	cleanedPath := ""
	if params.FolderPath != "" {
		if !filepath.IsAbs(params.FolderPath) {
			return nil, failure(protocol.CodeSchemaInvalid, "folder_must_be_absolute")
		}
		cleanedPath = filepath.Clean(params.FolderPath)
		info, err := os.Stat(cleanedPath)
		if err != nil {
			return nil, wireError(protocol.CodePathUnresolved)
		}
		if !info.IsDir() {
			return nil, failure(protocol.CodeSchemaInvalid, "not_directory")
		}
		root, err := os.OpenRoot(cleanedPath)
		if err != nil {
			return nil, wireError(protocol.CodePathUnresolved)
		}
		_ = root.Close()
	}

	p.opMu.Lock()
	defer p.opMu.Unlock()

	h.mu.Lock()
	if p.uninstalled || h.findFunctionalLocked(params.PluginID) != p {
		h.mu.Unlock()
		return nil, wireError(protocol.CodePathUnresolved)
	}
	if !slices.Contains(p.manifest.Capabilities, "fs.folder") {
		h.mu.Unlock()
		return nil, wireError(protocol.CodeCapabilityDenied)
	}
	prevFolderPath := p.folderPath
	prevGranted := slices.Clone(p.grantedCapabilities)
	prevEnabled := p.enabled
	prevSnapshot := p.snapshot
	prevLoadCaps := slices.Clone(p.load.Capabilities)
	prevLoadSchedule := p.load.Schedule
	prevLoadContext := p.load.Context
	prevLoadView := p.load.View
	p.folderPath = cleanedPath
	if p.folder != nil {
		p.folder.setPath(cleanedPath)
	}
	if cleanedPath == "" {
		p.grantedCapabilities = slices.DeleteFunc(slices.Clone(p.grantedCapabilities), func(c string) bool { return c == "fs.folder" })
		p.enabled = false
	} else {
		if !slices.Contains(p.grantedCapabilities, "fs.folder") {
			p.grantedCapabilities = append(p.grantedCapabilities, "fs.folder")
			p.grantedCapabilities = intersectCapabilities(p.manifest.Capabilities, p.grantedCapabilities)
		}
	}
	h.syncEntrySnapshotLocked(p, "stopped", "")
	durable, saveErr := h.saveRegistryCommitLocked()
	if saveErr != nil {
		p.folderPath = prevFolderPath
		if p.folder != nil {
			p.folder.setPath(prevFolderPath)
		}
		p.grantedCapabilities = prevGranted
		p.enabled = prevEnabled
		p.load.Capabilities = prevLoadCaps
		p.load.Schedule = prevLoadSchedule
		p.load.Context = prevLoadContext
		p.load.View = prevLoadView
		p.snapshot = prevSnapshot
		h.rebuildCatalogLocked()
		h.mu.Unlock()
		return nil, failure(protocol.CodeInternalError, "registry_save_failed")
	}
	toClose := p.worker
	p.worker = nil
	snap := p.snapshot
	h.rebuildCatalogLocked()
	h.mu.Unlock()

	if toClose != nil {
		toClose.close()
	}
	h.emitCurrentSnapshot()
	if !durable {
		return nil, failure(protocol.CodeInternalError, "registry_sync_failed")
	}
	return snap, nil
}

func (h *host) installPlugin(params installParams) (any, *protocol.Error) {
	h.lifecycleMu.Lock()
	defer h.lifecycleMu.Unlock()

	stagingDir, manifest, perr := stageAndValidatePlugin(params.SourceDir, h.installedDir)
	if perr != nil {
		return nil, perr
	}
	cleanupStaging := true
	defer func() {
		if cleanupStaging {
			_ = os.RemoveAll(stagingDir)
		}
	}()

	if manifest.ID == "installed" {
		return nil, diagnosticWireError(errors.New("plugin id \"installed\" is reserved"))
	}
	if manifest.Kind != "appearance" {
		for _, capName := range manifest.Capabilities {
			if !supportedCapability(capName) {
				return nil, diagnosticWireError(fmt.Errorf("unsupported capability %q", capName))
			}
		}
	}

	h.mu.Lock()
	existingFunc := h.findFunctionalLocked(manifest.ID)
	existingApp := h.findAppearanceLocked(manifest.ID)
	if (existingFunc != nil && existingFunc.source == "builtin") || (existingApp != nil && existingApp.source == "builtin") {
		h.mu.Unlock()
		return nil, diagnosticWireError(errors.New("plugin id collides with built-in plugin"))
	}
	if existingFunc != nil || existingApp != nil {
		h.mu.Unlock()
		return nil, diagnosticWireError(errors.New("plugin is already installed"))
	}
	h.mu.Unlock()

	targetDir := filepath.Join(h.installedDir, manifest.ID)
	if _, err := os.Lstat(targetDir); err == nil {
		return nil, diagnosticWireError(errors.New("plugin is already installed"))
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, failure(protocol.CodeInternalError, "install_move_failed")
	}
	superseded, supErr := findPendingPluginTxs(h.dataDir, manifest.ID, "")
	if supErr != nil {
		return nil, failure(protocol.CodeInternalError, "install_tx_failed")
	}
	tracked := make(map[string]bool)
	h.mu.Lock()
	committedDataOps := h.committedDataOpsLocked(superseded)
	for _, tp := range h.registry.CommittedCleanups {
		if tp != "" {
			tracked[filepath.Clean(tp)] = true
		}
	}
	h.mu.Unlock()
	for _, tx := range superseded {
		for _, tp := range tx.trashPaths() {
			if tp != "" {
				tracked[filepath.Clean(tp)] = true
			}
		}
	}
	hasLegacy, legacyErr := hasUntrackedLegacyBackupForPlugin(h.installedDir, h.dataDir, manifest.ID, tracked)
	if legacyErr != nil {
		return nil, failure(protocol.CodeInternalError, "install_tx_failed")
	}
	if hasLegacy {
		return nil, failure(protocol.CodeInternalError, "install_recovery_pending")
	}
	if _, err := h.restoreRetainedDataBeforeExpose(superseded, committedDataOps); err != nil {
		return nil, failure(protocol.CodeInternalError, "install_data_restore_failed")
	}
	stagedFP, fpErr := hashDir(stagingDir)
	if fpErr != nil {
		return nil, failure(protocol.CodeInternalError, "install_tx_failed")
	}
	if beforeStageIdentityHook != nil {
		beforeStageIdentityHook(stagingDir)
	}
	stagedID, idErr := dirIdentity(stagingDir)
	if idErr != nil || !strings.HasPrefix(stagedID, "tok:") {
		return nil, failure(protocol.CodeInternalError, "install_tx_failed")
	}
	opID := newOpID()
	if err := writeLifecycleTx(h.dataDir, lifecycleTx{
		OpID:              opID,
		Kind:              "install",
		PluginID:          manifest.ID,
		TargetDir:         targetDir,
		StagingDir:        stagingDir,
		StagedFingerprint: stagedFP,
		StagedIdentity:    stagedID,
	}); err != nil {
		return nil, failure(protocol.CodeInternalError, "install_tx_failed")
	}
	if err := os.Rename(stagingDir, targetDir); err != nil {
		_ = removeLifecycleTx(h.dataDir, opID)
		return nil, failure(protocol.CodeInternalError, "install_move_failed")
	}
	cleanupStaging = false
	if syncDir(h.installedDir) != nil {
		if removeVerifiedPluginDirAtomic(h.installedDir, targetDir, opID, stagedFP, stagedID, true) == nil {
			_ = removeLifecycleTx(h.dataDir, opID)
		}
		return nil, failure(protocol.CodeInternalError, "install_move_failed")
	}

	if manifest.Kind == "appearance" {
		app := buildAppearanceEntry("local", params.SourceDir, targetDir, 1, true, manifest)
		h.mu.Lock()
		prevLastOp := h.registry.LastCommittedOp
		prevCommittedOps := slices.Clone(h.registry.CommittedOps)
		prevSupersededPkgOps := slices.Clone(h.registry.SupersededPackageOps)
		prevCommittedCleanups := slices.Clone(h.registry.CommittedCleanups)
		prevPendingCleanups := slices.Clone(h.registry.PendingCleanups)
		prevDeferred, hadDeferred := h.deferredRegistryRecords[manifest.ID]
		delete(h.deferredRegistryRecords, manifest.ID)
		h.appearances = append(h.appearances, app)
		h.recordCommittedOpLocked(opID, nil, superseded, false)
		durable, saveErr := h.saveRegistryCommitLocked()
		if saveErr != nil {
			h.appearances = slices.DeleteFunc(h.appearances, func(item *appearanceEntry) bool { return item == app })
			if hadDeferred {
				h.deferredRegistryRecords[manifest.ID] = prevDeferred
			}
			h.registry.LastCommittedOp = prevLastOp
			h.registry.CommittedOps = prevCommittedOps
			h.registry.SupersededPackageOps = prevSupersededPkgOps
			h.registry.CommittedCleanups = prevCommittedCleanups
			h.registry.PendingCleanups = prevPendingCleanups
			h.mu.Unlock()
			if removeVerifiedPluginDirAtomic(h.installedDir, targetDir, opID, stagedFP, stagedID, true) == nil {
				_ = removeLifecycleTx(h.dataDir, opID)
			}
			return nil, failure(protocol.CodeInternalError, "registry_save_failed")
		}
		snap := app.snapshot
		h.mu.Unlock()
		if durable && syncDir(h.installedDir) == nil {
			removedOps, doneTrash, _ := h.cleanupSupersededTxs(superseded, false, committedDataOps)
			if removeLifecycleTx(h.dataDir, opID) == nil {
				clearStageIdentity(targetDir, stagedID)
				removedOps = append(removedOps, opID)
			}
			h.finishCommittedLifecycle(removedOps, doneTrash)
		}
		h.emitCurrentSnapshot()
		return snap, nil
	}

	granted := []string{}
	hasFolderCap := slices.Contains(manifest.Capabilities, "fs.folder")
	enabled := false
	if params.ApproveCapabilities {
		for _, capName := range manifest.Capabilities {
			if capName != "fs.folder" {
				granted = append(granted, capName)
			}
		}
		enabled = !hasFolderCap
	} else if len(manifest.Capabilities) == 0 {
		enabled = true
	}

	entry, err := h.buildFunctionalEntry(os.DirFS(targetDir), targetDir, "local", params.SourceDir, 1, enabled, granted, "", manifest)
	if err != nil {
		if removeVerifiedPluginDirAtomic(h.installedDir, targetDir, opID, stagedFP, stagedID, true) == nil {
			_ = removeLifecycleTx(h.dataDir, opID)
		}
		return nil, diagnosticWireError(err)
	}

	h.mu.Lock()
	prevLastOp := h.registry.LastCommittedOp
	prevCommittedOps := slices.Clone(h.registry.CommittedOps)
	prevSupersededPkgOps := slices.Clone(h.registry.SupersededPackageOps)
	prevCommittedCleanups := slices.Clone(h.registry.CommittedCleanups)
	prevPendingCleanups := slices.Clone(h.registry.PendingCleanups)
	prevDeferred, hadDeferred := h.deferredRegistryRecords[manifest.ID]
	delete(h.deferredRegistryRecords, manifest.ID)
	h.plugins = append(h.plugins, entry)
	h.recordCommittedOpLocked(opID, nil, superseded, false)
	durable, saveErr := h.saveRegistryCommitLocked()
	if saveErr != nil {
		h.plugins = slices.DeleteFunc(h.plugins, func(item *pluginEntry) bool { return item == entry })
		if hadDeferred {
			h.deferredRegistryRecords[manifest.ID] = prevDeferred
		}
		h.registry.LastCommittedOp = prevLastOp
		h.registry.CommittedOps = prevCommittedOps
		h.registry.SupersededPackageOps = prevSupersededPkgOps
		h.registry.CommittedCleanups = prevCommittedCleanups
		h.registry.PendingCleanups = prevPendingCleanups
		h.rebuildCatalogLocked()
		h.mu.Unlock()
		if removeVerifiedPluginDirAtomic(h.installedDir, targetDir, opID, stagedFP, stagedID, true) == nil {
			_ = removeLifecycleTx(h.dataDir, opID)
		}
		return nil, failure(protocol.CodeInternalError, "registry_save_failed")
	}
	snap := entry.snapshot
	h.rebuildCatalogLocked()
	h.mu.Unlock()

	if durable && syncDir(h.installedDir) == nil {
		removedOps, doneTrash, _ := h.cleanupSupersededTxs(superseded, false, committedDataOps)
		if removeLifecycleTx(h.dataDir, opID) == nil {
			clearStageIdentity(targetDir, stagedID)
			removedOps = append(removedOps, opID)
		}
		h.finishCommittedLifecycle(removedOps, doneTrash)
	}
	h.emitCurrentSnapshot()
	return snap, nil
}

func (h *host) reloadPlugin(params reloadParams) (any, *protocol.Error) {
	h.lifecycleMu.Lock()
	defer h.lifecycleMu.Unlock()

	h.mu.Lock()
	p := h.findFunctionalLocked(params.PluginID)
	app := h.findAppearanceLocked(params.PluginID)
	if p == nil && app == nil {
		h.mu.Unlock()
		return nil, wireError(protocol.CodePathUnresolved)
	}
	h.mu.Unlock()

	if app != nil {
		app.opMu.Lock()
		defer app.opMu.Unlock()

		h.mu.Lock()
		if app.uninstalled || h.findAppearanceLocked(params.PluginID) != app {
			h.mu.Unlock()
			return nil, wireError(protocol.CodePathUnresolved)
		}
		source := app.source
		sourceDir := app.sourceDir
		installDir := app.dir
		oldKind := app.manifest.Kind
		h.mu.Unlock()

		if source != "local" {
			return nil, wireError(protocol.CodeCapabilityDenied)
		}

		stageFrom := installDir
		if params.SourceDir != "" {
			stageFrom = params.SourceDir
		} else if sourceDir != "" {
			if info, err := os.Stat(sourceDir); err == nil && info.IsDir() {
				stageFrom = sourceDir
			}
		}

		stagingDir, manifest, perr := stageAndValidatePlugin(stageFrom, h.installedDir)
		if perr != nil {
			return nil, perr
		}
		cleanupStaging := true
		defer func() {
			if cleanupStaging {
				_ = os.RemoveAll(stagingDir)
			}
		}()

		if manifest.ID != params.PluginID {
			return nil, diagnosticWireError(errors.New("reloaded manifest id does not match plugin id"))
		}
		if manifest.Kind != oldKind {
			return nil, diagnosticWireError(errors.New("reloaded manifest kind cannot change"))
		}

		superseded, supErr := findPendingPluginTxs(h.dataDir, params.PluginID, "")
		if supErr != nil {
			return nil, failure(protocol.CodeInternalError, "reload_tx_failed")
		}
		h.mu.Lock()
		committedDataOps := h.committedDataOpsLocked(superseded)
		h.mu.Unlock()
		if _, err := h.restoreRetainedDataBeforeExpose(superseded, committedDataOps); err != nil {
			return nil, failure(protocol.CodeInternalError, "reload_data_restore_failed")
		}
		stagedFP, fpErr := hashDir(stagingDir)
		if fpErr != nil {
			return nil, failure(protocol.CodeInternalError, "reload_tx_failed")
		}
		if beforeStageIdentityHook != nil {
			beforeStageIdentityHook(stagingDir)
		}
		stagedID, idErr := dirIdentity(stagingDir)
		if idErr != nil || !strings.HasPrefix(stagedID, "tok:") {
			return nil, failure(protocol.CodeInternalError, "reload_tx_failed")
		}
		opID := newOpID()
		backupDir := swapBackupPath(stagingDir, installDir, h.installedDir)
		noBackup := false
		if _, statErr := os.Lstat(installDir); errors.Is(statErr, os.ErrNotExist) {
			noBackup = true
			backupDir = ""
		} else if statErr != nil {
			return nil, failure(protocol.CodeInternalError, "reload_swap_failed")
		}
		if err := writeLifecycleTx(h.dataDir, lifecycleTx{
			OpID:              opID,
			Kind:              "reload",
			PluginID:          params.PluginID,
			TargetDir:         installDir,
			StagingDir:        stagingDir,
			StagedFingerprint: stagedFP,
			StagedIdentity:    stagedID,
			NoBackup:          noBackup,
			BackupDir:         backupDir,
		}); err != nil {
			return nil, failure(protocol.CodeInternalError, "reload_tx_failed")
		}
		swap, rollbackPending, err := beginDirectorySwapTo(stagingDir, installDir, backupDir, stagedFP, stagedID)
		if err != nil {
			if !rollbackPending && syncDir(h.installedDir) == nil {
				_ = removeLifecycleTx(h.dataDir, opID)
			}
			return nil, failure(protocol.CodeInternalError, "reload_swap_failed")
		}
		cleanupStaging = false
		if syncDir(h.installedDir) != nil {
			if swap.rollback() == nil && syncDir(h.installedDir) == nil {
				_ = removeLifecycleTx(h.dataDir, opID)
			}
			return nil, failure(protocol.CodeInternalError, "reload_swap_failed")
		}

		h.mu.Lock()
		if app.uninstalled || h.findAppearanceLocked(params.PluginID) != app {
			rbErr := swap.rollback()
			h.mu.Unlock()
			if rbErr == nil && syncDir(h.installedDir) == nil {
				_ = removeLifecycleTx(h.dataDir, opID)
			}
			return nil, wireError(protocol.CodePathUnresolved)
		}
		prevRevision := app.revision
		prevManifest := app.manifest
		prevSourceDir := app.sourceDir
		prevSnapshot := app.snapshot
		prevLastOp := h.registry.LastCommittedOp
		prevCommittedOps := slices.Clone(h.registry.CommittedOps)
		prevSupersededPkgOps := slices.Clone(h.registry.SupersededPackageOps)
		prevCommittedCleanups := slices.Clone(h.registry.CommittedCleanups)
		prevPendingCleanups := slices.Clone(h.registry.PendingCleanups)
		app.revision++
		app.manifest = manifest
		if params.SourceDir != "" {
			app.sourceDir = params.SourceDir
		}
		updated := buildAppearanceEntry(app.source, app.sourceDir, app.dir, app.revision, app.enabled, manifest)
		app.snapshot = updated.snapshot
		var reloadTrash []string
		if swap.hadTarget {
			reloadTrash = []string{backupDir}
		}
		h.recordCommittedOpLocked(opID, reloadTrash, superseded, false)
		durable, saveErr := h.saveRegistryCommitLocked()
		if saveErr != nil {
			app.revision = prevRevision
			app.manifest = prevManifest
			app.sourceDir = prevSourceDir
			app.snapshot = prevSnapshot
			h.registry.LastCommittedOp = prevLastOp
			h.registry.CommittedOps = prevCommittedOps
			h.registry.SupersededPackageOps = prevSupersededPkgOps
			h.registry.CommittedCleanups = prevCommittedCleanups
			h.registry.PendingCleanups = prevPendingCleanups
			rbErr := swap.rollback()
			h.mu.Unlock()
			if rbErr == nil && syncDir(h.installedDir) == nil {
				_ = removeLifecycleTx(h.dataDir, opID)
			}
			return nil, failure(protocol.CodeInternalError, "registry_save_failed")
		}
		snap := app.snapshot
		h.mu.Unlock()

		if durable && syncDir(h.installedDir) == nil {
			removedOps, doneTrash, _ := h.cleanupSupersededTxs(superseded, false, committedDataOps)
			if removeLifecycleTx(h.dataDir, opID) == nil {
				clearStageIdentity(installDir, stagedID)
				removedOps = append(removedOps, opID)
			}
			if swap.hadTarget && swap.commit() == nil {
				doneTrash = append(doneTrash, backupDir)
			}
			h.finishCommittedLifecycle(removedOps, doneTrash)
		}
		h.emitCurrentSnapshot()
		return snap, nil
	}

	p.opMu.Lock()
	defer p.opMu.Unlock()

	h.mu.Lock()
	if p.uninstalled || h.findFunctionalLocked(params.PluginID) != p {
		h.mu.Unlock()
		return nil, wireError(protocol.CodePathUnresolved)
	}
	source := p.source
	sourceDir := p.sourceDir
	installDir := p.dir
	oldKind := p.manifest.Kind
	h.mu.Unlock()

	if source != "local" {
		return nil, wireError(protocol.CodeCapabilityDenied)
	}

	stageFrom := installDir
	if params.SourceDir != "" {
		stageFrom = params.SourceDir
	} else if sourceDir != "" {
		if info, err := os.Stat(sourceDir); err == nil && info.IsDir() {
			stageFrom = sourceDir
		}
	}

	stagingDir, manifest, perr := stageAndValidatePlugin(stageFrom, h.installedDir)
	if perr != nil {
		return nil, perr
	}
	cleanupStaging := true
	defer func() {
		if cleanupStaging {
			_ = os.RemoveAll(stagingDir)
		}
	}()

	if manifest.ID != params.PluginID {
		return nil, diagnosticWireError(errors.New("reloaded manifest id does not match plugin id"))
	}
	if manifest.Kind != oldKind {
		return nil, diagnosticWireError(errors.New("reloaded manifest kind cannot change"))
	}
	for _, capName := range manifest.Capabilities {
		if !supportedCapability(capName) {
			return nil, diagnosticWireError(fmt.Errorf("unsupported capability %q", capName))
		}
	}

	workerFiles, err := collectWorkerFiles(os.DirFS(stagingDir))
	if err != nil {
		return nil, diagnosticWireError(err)
	}

	superseded, supErr := findPendingPluginTxs(h.dataDir, params.PluginID, "")
	if supErr != nil {
		return nil, failure(protocol.CodeInternalError, "reload_tx_failed")
	}
	h.mu.Lock()
	committedDataOps := h.committedDataOpsLocked(superseded)
	schedHandle := p.schedule
	storageHandle := p.storage
	h.mu.Unlock()
	restoredRetainedData, restoreErr := h.restoreRetainedDataBeforeExpose(superseded, committedDataOps)
	if restoredRetainedData {
		schedHandle.invalidateCache()
		storageHandle.invalidateCache()
	}
	if restoreErr != nil {
		return nil, failure(protocol.CodeInternalError, "reload_data_restore_failed")
	}

	stagedFP, fpErr := hashDir(stagingDir)
	if fpErr != nil {
		return nil, failure(protocol.CodeInternalError, "reload_tx_failed")
	}
	if beforeStageIdentityHook != nil {
		beforeStageIdentityHook(stagingDir)
	}
	stagedID, idErr := dirIdentity(stagingDir)
	if idErr != nil || !strings.HasPrefix(stagedID, "tok:") {
		return nil, failure(protocol.CodeInternalError, "reload_tx_failed")
	}
	opID := newOpID()
	backupDir := swapBackupPath(stagingDir, installDir, h.installedDir)
	noBackup := false
	if _, statErr := os.Lstat(installDir); errors.Is(statErr, os.ErrNotExist) {
		noBackup = true
		backupDir = ""
	} else if statErr != nil {
		return nil, failure(protocol.CodeInternalError, "reload_swap_failed")
	}
	p.assetMu.Lock()
	if err := writeLifecycleTx(h.dataDir, lifecycleTx{
		OpID:              opID,
		Kind:              "reload",
		PluginID:          params.PluginID,
		TargetDir:         installDir,
		StagingDir:        stagingDir,
		StagedFingerprint: stagedFP,
		StagedIdentity:    stagedID,
		NoBackup:          noBackup,
		BackupDir:         backupDir,
	}); err != nil {
		p.assetMu.Unlock()
		return nil, failure(protocol.CodeInternalError, "reload_tx_failed")
	}
	swap, rollbackPending, err := beginDirectorySwapTo(stagingDir, installDir, backupDir, stagedFP, stagedID)
	if err != nil {
		if !rollbackPending && syncDir(h.installedDir) == nil {
			_ = removeLifecycleTx(h.dataDir, opID)
		}
		p.assetMu.Unlock()
		return nil, failure(protocol.CodeInternalError, "reload_swap_failed")
	}
	cleanupStaging = false
	if syncDir(h.installedDir) != nil {
		rbErr := swap.rollback()
		p.assetMu.Unlock()
		if rbErr == nil && syncDir(h.installedDir) == nil {
			_ = removeLifecycleTx(h.dataDir, opID)
		}
		return nil, failure(protocol.CodeInternalError, "reload_swap_failed")
	}

	h.mu.Lock()
	if p.uninstalled || h.findFunctionalLocked(params.PluginID) != p {
		rbErr := swap.rollback()
		h.mu.Unlock()
		p.assetMu.Unlock()
		if rbErr == nil && syncDir(h.installedDir) == nil {
			_ = removeLifecycleTx(h.dataDir, opID)
		}
		return nil, wireError(protocol.CodePathUnresolved)
	}
	prevRevision := p.revision
	prevManifest := p.manifest
	prevSourceDir := p.sourceDir
	prevGranted := slices.Clone(p.grantedCapabilities)
	prevEnabled := p.enabled
	prevStorage := p.storage
	prevSchedule := p.schedule
	prevNotify := p.notify
	prevFolder := p.folder
	prevLoad := p.load
	prevLoad.Capabilities = slices.Clone(p.load.Capabilities)
	prevLoad.Tools = slices.Clone(p.load.Tools)
	prevLoad.Files = slices.Clone(p.load.Files)
	prevCrashes := slices.Clone(p.crashes)
	prevSnapshot := p.snapshot
	prevLastOp := h.registry.LastCommittedOp
	prevCommittedOps := slices.Clone(h.registry.CommittedOps)
	prevSupersededPkgOps := slices.Clone(h.registry.SupersededPackageOps)
	prevCommittedCleanups := slices.Clone(h.registry.CommittedCleanups)
	prevPendingCleanups := slices.Clone(h.registry.PendingCleanups)

	p.revision++
	p.manifest = manifest
	if params.SourceDir != "" {
		p.sourceDir = params.SourceDir
	}
	p.grantedCapabilities = intersectCapabilities(manifest.Capabilities, p.grantedCapabilities)
	pending := computePendingCapabilities(manifest.Capabilities, p.grantedCapabilities)
	if len(pending) > 0 {
		p.enabled = false
	}
	if slices.Contains(manifest.Capabilities, "fs.folder") && p.folderPath == "" {
		p.enabled = false
	}
	if slices.Contains(manifest.Capabilities, "storage") && p.storage == nil {
		p.storage = &pluginStorage{filename: filepath.Join(h.dataDir, manifest.ID, "storage.json")}
	}
	if slices.Contains(manifest.Capabilities, "schedule") && p.schedule == nil {
		p.schedule = newPluginScheduler(h.dataDir, manifest.ID)
	}
	if slices.Contains(manifest.Capabilities, "notify") && p.notify == nil {
		p.notify = newPluginNotifier(manifest.ID, h.now, h.emitEvent, h.audit)
	}
	if slices.Contains(manifest.Capabilities, "fs.folder") && p.folder == nil {
		p.folder = newPluginFolder(p.folderPath)
	}
	p.load.API = manifest.API
	p.load.Entry = manifest.Worker
	p.load.Files = workerFiles
	p.load.Tools = make([]string, 0, len(manifest.Contributes.Tools))
	for _, tool := range manifest.Contributes.Tools {
		p.load.Tools = append(p.load.Tools, tool.Name)
	}
	p.crashes = nil
	h.syncEntrySnapshotLocked(p, "stopped", "")
	var reloadTrash []string
	if swap.hadTarget {
		reloadTrash = []string{backupDir}
	}
	h.recordCommittedOpLocked(opID, reloadTrash, superseded, false)
	durable, saveErr := h.saveRegistryCommitLocked()
	if saveErr != nil {
		p.revision = prevRevision
		p.manifest = prevManifest
		p.sourceDir = prevSourceDir
		p.grantedCapabilities = prevGranted
		p.enabled = prevEnabled
		p.storage = prevStorage
		p.schedule = prevSchedule
		p.notify = prevNotify
		p.folder = prevFolder
		p.load = prevLoad
		p.crashes = prevCrashes
		p.snapshot = prevSnapshot
		h.registry.LastCommittedOp = prevLastOp
		h.registry.CommittedOps = prevCommittedOps
		h.registry.SupersededPackageOps = prevSupersededPkgOps
		h.registry.CommittedCleanups = prevCommittedCleanups
		h.registry.PendingCleanups = prevPendingCleanups
		rbErr := swap.rollback()
		h.mu.Unlock()
		p.assetMu.Unlock()
		if rbErr == nil && syncDir(h.installedDir) == nil {
			_ = removeLifecycleTx(h.dataDir, opID)
		}
		return nil, failure(protocol.CodeInternalError, "registry_save_failed")
	}
	toClose := p.worker
	p.worker = nil
	snap := p.snapshot
	h.rebuildCatalogLocked()
	h.mu.Unlock()

	if durable && syncDir(h.installedDir) == nil {
		removedOps, doneTrash, _ := h.cleanupSupersededTxs(superseded, false, committedDataOps)
		if removeLifecycleTx(h.dataDir, opID) == nil {
			clearStageIdentity(installDir, stagedID)
			removedOps = append(removedOps, opID)
		}
		commitErr := swap.commit()
		p.assetMu.Unlock()
		if swap.hadTarget && commitErr == nil {
			doneTrash = append(doneTrash, backupDir)
		}
		h.finishCommittedLifecycle(removedOps, doneTrash)
	} else {
		p.assetMu.Unlock()
	}
	if toClose != nil {
		toClose.close()
	}
	h.emitCurrentSnapshot()
	return snap, nil
}

func (h *host) uninstallPlugin(params uninstallParams) (any, *protocol.Error) {
	h.lifecycleMu.Lock()
	defer h.lifecycleMu.Unlock()

	stoppedWorker := false
	emittedSnapshot := false
	defer func() {
		if stoppedWorker && !emittedSnapshot {
			h.emitCurrentSnapshot()
		}
	}()

	h.mu.Lock()
	p := h.findFunctionalLocked(params.PluginID)
	app := h.findAppearanceLocked(params.PluginID)
	if p == nil && app == nil {
		h.mu.Unlock()
		return nil, wireError(protocol.CodePathUnresolved)
	}
	if (p != nil && p.source == "builtin") || (app != nil && app.source == "builtin") {
		h.mu.Unlock()
		return nil, wireError(protocol.CodeCapabilityDenied)
	}
	h.mu.Unlock()

	installDir := filepath.Join(h.installedDir, params.PluginID)
	pluginDataDir := filepath.Clean(filepath.Join(h.dataDir, params.PluginID))
	isReservedDataAlias := pluginDataDir == filepath.Clean(h.installedDir) || pluginDataDir == filepath.Clean(h.dataDir)
	prepareAll := func() (string, *directoryRemove, *directoryRemove, *legacyFilesRemove, lifecycleTx, *protocol.Error) {
		installRem, err := prepareDirectoryRemove(installDir, h.installedDir, params.PluginID)
		if err != nil {
			return "", nil, nil, nil, lifecycleTx{}, failure(protocol.CodeInternalError, "uninstall_remove_failed")
		}
		var dataRem *directoryRemove
		if params.DeleteData && !isReservedDataAlias {
			dataRem, err = prepareDirectoryRemove(pluginDataDir, h.dataDir, params.PluginID)
			if err != nil {
				installRem.discardPrepared()
				return "", nil, nil, nil, lifecycleTx{}, failure(protocol.CodeInternalError, "uninstall_data_remove_failed")
			}
		}
		var legacyRem *legacyFilesRemove
		if params.DeleteData && isReservedDataAlias && params.PluginID == "installed" {
			legacyRem, err = prepareLegacyFilesRemove(h.installedDir, []string{"storage.json", "schedules.json"})
			if err != nil {
				dataRem.discardPrepared()
				installRem.discardPrepared()
				return "", nil, nil, nil, lifecycleTx{}, failure(protocol.CodeInternalError, "uninstall_data_remove_failed")
			}
		}
		opID := newOpID()
		tx := lifecycleTx{
			OpID:     opID,
			Kind:     "uninstall",
			PluginID: params.PluginID,
		}
		if installRem.hasWork() {
			tx.TargetDir = installRem.targetDir
			tx.BackupDir = installRem.backupDir
			tx.BackupTrash = installRem.trashParent
		}
		if dataRem.hasWork() {
			tx.DataDir = dataRem.targetDir
			tx.DataBackupDir = dataRem.backupDir
			tx.DataTrash = dataRem.trashParent
		}
		if legacyRem.hasWork() {
			tx.LegacyDir = legacyRem.dir
			tx.LegacyTrash = legacyRem.trashParent
			tx.LegacyFiles = slices.Clone(legacyRem.files)
		}
		if err := writeLifecycleTx(h.dataDir, tx); err != nil {
			legacyRem.discardPrepared()
			dataRem.discardPrepared()
			installRem.discardPrepared()
			return "", nil, nil, nil, lifecycleTx{}, failure(protocol.CodeInternalError, "uninstall_tx_failed")
		}
		if err := installRem.execute(); err != nil {
			legacyRem.discardPrepared()
			dataRem.discardPrepared()
			installRem.discardPrepared()
			_ = removeLifecycleTx(h.dataDir, opID)
			return "", nil, nil, nil, lifecycleTx{}, failure(protocol.CodeInternalError, "uninstall_remove_failed")
		}
		if err := dataRem.execute(); err != nil {
			legacyRem.discardPrepared()
			dataRem.discardPrepared()
			if installRem.rollback() == nil && syncDir(h.installedDir) == nil {
				_ = removeLifecycleTx(h.dataDir, opID)
			}
			return "", nil, nil, nil, lifecycleTx{}, failure(protocol.CodeInternalError, "uninstall_data_remove_failed")
		}
		if err := legacyRem.execute(); err != nil {
			rbLegacy := legacyRem.rollback()
			rbData := dataRem.rollback()
			rbInstall := installRem.rollback()
			if rbLegacy == nil && rbData == nil && rbInstall == nil && syncDir(h.installedDir) == nil && syncDir(h.dataDir) == nil {
				_ = removeLifecycleTx(h.dataDir, opID)
			}
			return "", nil, nil, nil, lifecycleTx{}, failure(protocol.CodeInternalError, "uninstall_data_remove_failed")
		}
		syncOK := syncDir(h.installedDir) == nil
		if syncOK && installRem.hasWork() {
			syncOK = syncDir(installRem.trashPath()) == nil
		}
		if syncOK && (params.DeleteData || dataRem.hasWork()) {
			syncOK = syncDir(h.dataDir) == nil
		}
		if syncOK && dataRem.hasWork() {
			syncOK = syncDir(dataRem.trashPath()) == nil
		}
		if syncOK && legacyRem.hasWork() {
			syncOK = syncDir(legacyRem.trashPath()) == nil
		}
		if !syncOK {
			rbLegacy := legacyRem.rollback()
			rbData := dataRem.rollback()
			rbInstall := installRem.rollback()
			if rbLegacy == nil && rbData == nil && rbInstall == nil && syncDir(h.installedDir) == nil && syncDir(h.dataDir) == nil {
				_ = removeLifecycleTx(h.dataDir, opID)
			}
			return "", nil, nil, nil, lifecycleTx{}, failure(protocol.CodeInternalError, "uninstall_remove_failed")
		}
		return opID, installRem, dataRem, legacyRem, tx, nil
	}
	commitAll := func(opID string, superseded []lifecycleTx, committedDataOps map[string]bool, installRem, dataRem *directoryRemove, legacyRem *legacyFilesRemove) error {
		if syncDir(h.installedDir) != nil || syncDir(h.dataDir) != nil {
			return errors.New("uninstall_sync_failed")
		}
		removedOps, doneTrash, supErr := h.cleanupSupersededTxs(superseded, params.DeleteData, committedDataOps)
		if removeLifecycleTx(h.dataDir, opID) == nil {
			removedOps = append(removedOps, opID)
		}
		var errs []error
		if supErr != nil {
			errs = append(errs, supErr)
		}
		if tp := installRem.trashPath(); tp != "" {
			if err := installRem.commit(); err != nil {
				errs = append(errs, err)
			} else {
				doneTrash = append(doneTrash, tp)
			}
		}
		if tp := dataRem.trashPath(); tp != "" {
			if err := dataRem.commit(); err != nil {
				errs = append(errs, err)
			} else {
				doneTrash = append(doneTrash, tp)
			}
		}
		if tp := legacyRem.trashPath(); tp != "" {
			if err := legacyRem.commit(); err != nil {
				errs = append(errs, err)
			} else {
				doneTrash = append(doneTrash, tp)
			}
		}
		h.finishCommittedLifecycle(removedOps, doneTrash)
		return errors.Join(errs...)
	}

	var cleanErr error
	if p != nil {
		p.opMu.Lock()
		defer p.opMu.Unlock()

		superseded, supErr := findPendingPluginTxs(h.dataDir, params.PluginID, "")
		if supErr != nil {
			return nil, failure(protocol.CodeInternalError, "uninstall_tx_failed")
		}

		h.mu.Lock()
		if p.uninstalled || h.findFunctionalLocked(params.PluginID) != p {
			h.mu.Unlock()
			return nil, wireError(protocol.CodePathUnresolved)
		}
		toClose := p.worker
		p.worker = nil
		if toClose != nil {
			stoppedWorker = true
			if p.snapshot.State == "running" {
				h.syncEntrySnapshotLocked(p, "stopped", "")
			}
		}
		h.mu.Unlock()
		if toClose != nil {
			toClose.close()
		}

		p.assetMu.Lock()
		opID, installRem, dataRem, legacyRem, tx, perr := prepareAll()
		if perr != nil {
			p.assetMu.Unlock()
			return nil, perr
		}

		h.mu.Lock()
		if p.uninstalled || h.findFunctionalLocked(params.PluginID) != p {
			rbLegacy := legacyRem.rollback()
			rbData := dataRem.rollback()
			rbInstall := installRem.rollback()
			h.mu.Unlock()
			p.assetMu.Unlock()
			if rbLegacy == nil && rbData == nil && rbInstall == nil && syncDir(h.installedDir) == nil && syncDir(h.dataDir) == nil {
				_ = removeLifecycleTx(h.dataDir, opID)
			}
			return nil, wireError(protocol.CodePathUnresolved)
		}
		committedDataOps := h.committedDataOpsLocked(superseded)
		prevPlugins := slices.Clone(h.plugins)
		prevEnabled := p.enabled
		prevLastOp := h.registry.LastCommittedOp
		prevCommittedOps := slices.Clone(h.registry.CommittedOps)
		prevSupersededPkgOps := slices.Clone(h.registry.SupersededPackageOps)
		prevCommittedCleanups := slices.Clone(h.registry.CommittedCleanups)
		prevPendingCleanups := slices.Clone(h.registry.PendingCleanups)
		p.enabled = false
		p.uninstalled = true
		h.plugins = slices.DeleteFunc(h.plugins, func(item *pluginEntry) bool { return item == p })
		h.recordCommittedOpLocked(opID, tx.trashPaths(), superseded, params.DeleteData)
		durable, saveErr := h.saveRegistryCommitLocked()
		if saveErr != nil {
			h.plugins = prevPlugins
			p.enabled = prevEnabled
			p.uninstalled = false
			h.registry.LastCommittedOp = prevLastOp
			h.registry.CommittedOps = prevCommittedOps
			h.registry.SupersededPackageOps = prevSupersededPkgOps
			h.registry.CommittedCleanups = prevCommittedCleanups
			h.registry.PendingCleanups = prevPendingCleanups
			h.rebuildCatalogLocked()
			rbLegacy := legacyRem.rollback()
			rbData := dataRem.rollback()
			rbInstall := installRem.rollback()
			h.mu.Unlock()
			p.assetMu.Unlock()
			if rbLegacy == nil && rbData == nil && rbInstall == nil && syncDir(h.installedDir) == nil && syncDir(h.dataDir) == nil {
				_ = removeLifecycleTx(h.dataDir, opID)
			}
			return nil, failure(protocol.CodeInternalError, "registry_save_failed")
		}
		p.load.Files = nil
		h.rebuildCatalogLocked()
		h.mu.Unlock()
		p.assetMu.Unlock()

		if durable {
			cleanErr = commitAll(opID, superseded, committedDataOps, installRem, dataRem, legacyRem)
		} else {
			cleanErr = errors.New("registry_sync_failed")
		}
	} else {
		app.opMu.Lock()
		defer app.opMu.Unlock()

		superseded, supErr := findPendingPluginTxs(h.dataDir, params.PluginID, "")
		if supErr != nil {
			return nil, failure(protocol.CodeInternalError, "uninstall_tx_failed")
		}

		opID, installRem, dataRem, legacyRem, tx, perr := prepareAll()
		if perr != nil {
			return nil, perr
		}

		h.mu.Lock()
		if app.uninstalled || h.findAppearanceLocked(params.PluginID) != app {
			rbLegacy := legacyRem.rollback()
			rbData := dataRem.rollback()
			rbInstall := installRem.rollback()
			h.mu.Unlock()
			if rbLegacy == nil && rbData == nil && rbInstall == nil && syncDir(h.installedDir) == nil && syncDir(h.dataDir) == nil {
				_ = removeLifecycleTx(h.dataDir, opID)
			}
			return nil, wireError(protocol.CodePathUnresolved)
		}
		committedDataOps := h.committedDataOpsLocked(superseded)
		prevApps := slices.Clone(h.appearances)
		prevLastOp := h.registry.LastCommittedOp
		prevCommittedOps := slices.Clone(h.registry.CommittedOps)
		prevSupersededPkgOps := slices.Clone(h.registry.SupersededPackageOps)
		prevCommittedCleanups := slices.Clone(h.registry.CommittedCleanups)
		prevPendingCleanups := slices.Clone(h.registry.PendingCleanups)
		app.uninstalled = true
		h.appearances = slices.DeleteFunc(h.appearances, func(item *appearanceEntry) bool { return item == app })
		h.recordCommittedOpLocked(opID, tx.trashPaths(), superseded, params.DeleteData)
		durable, saveErr := h.saveRegistryCommitLocked()
		if saveErr != nil {
			h.appearances = prevApps
			app.uninstalled = false
			h.registry.LastCommittedOp = prevLastOp
			h.registry.CommittedOps = prevCommittedOps
			h.registry.SupersededPackageOps = prevSupersededPkgOps
			h.registry.CommittedCleanups = prevCommittedCleanups
			h.registry.PendingCleanups = prevPendingCleanups
			rbLegacy := legacyRem.rollback()
			rbData := dataRem.rollback()
			rbInstall := installRem.rollback()
			h.mu.Unlock()
			if rbLegacy == nil && rbData == nil && rbInstall == nil && syncDir(h.installedDir) == nil && syncDir(h.dataDir) == nil {
				_ = removeLifecycleTx(h.dataDir, opID)
			}
			return nil, failure(protocol.CodeInternalError, "registry_save_failed")
		}
		h.mu.Unlock()

		if durable {
			cleanErr = commitAll(opID, superseded, committedDataOps, installRem, dataRem, legacyRem)
		} else {
			cleanErr = errors.New("registry_sync_failed")
		}
	}

	emittedSnapshot = true
	h.emitCurrentSnapshot()
	if cleanErr != nil {
		return nil, failure(protocol.CodeInternalError, "uninstall_cleanup_failed")
	}
	return map[string]any{"uninstalled": true}, nil
}

func (h *host) dispatchToolInvoke(ctx context.Context, raw json.RawMessage) (any, *protocol.Error) {
	var call toolInvocation
	if len(raw) > protocol.PluginPayloadLimit || json.Unmarshal(raw, &call) != nil {
		return nil, wireError(protocol.CodeSchemaInvalid)
	}
	input, err := jsonschema.UnmarshalJSON(bytes.NewReader(call.Input))
	if err != nil {
		return nil, wireError(protocol.CodeSchemaInvalid)
	}

	h.mu.Lock()
	initialTool, ok := h.tools[call.Name]
	if !ok {
		h.mu.Unlock()
		return nil, wireError(protocol.CodePluginNotEnabled)
	}
	plugin := initialTool.plugin
	h.mu.Unlock()

	plugin.opMu.Lock()
	defer plugin.opMu.Unlock()

	h.mu.Lock()
	tool, ok := h.tools[call.Name]
	if !ok || tool.plugin != plugin || plugin.uninstalled || h.findFunctionalLocked(plugin.manifest.ID) != plugin {
		h.mu.Unlock()
		return nil, wireError(protocol.CodePluginNotEnabled)
	}
	enabled := plugin.enabled
	state := plugin.snapshot.State
	hasAgentTools := slices.Contains(plugin.grantedCapabilities, "agent.tools")
	confirm := tool.confirm
	readOnly := tool.readOnly
	schema := tool.schema
	descriptorHash := tool.descriptor.DescriptorHash
	workerName := tool.workerName
	pluginID := plugin.manifest.ID
	h.mu.Unlock()

	if !enabled {
		return nil, wireError(protocol.CodePluginNotEnabled)
	}
	if state == "failed" {
		return nil, wireError(protocol.CodePluginFailed)
	}
	if !hasAgentTools {
		return nil, wireError(protocol.CodeCapabilityDenied)
	}
	if call.ExpectedDescriptorHash != "" && descriptorHash != call.ExpectedDescriptorHash {
		return nil, failure(protocol.CodeCapabilitiesChanged, "plugin_tool_changed")
	}
	if confirm && !call.Approved {
		return nil, wireError(protocol.CodeCapabilityDenied)
	}
	if call.RequireReadOnly && !readOnly {
		return nil, wireError(protocol.CodeCapabilityDenied)
	}
	if schema.Validate(input) != nil {
		return nil, wireError(protocol.CodeSchemaInvalid)
	}

	res, perr := h.invokePluginLocked(ctx, plugin, protocol.PluginInvokeRequest{
		Kind:    "tool",
		Name:    workerName,
		Input:   call.Input,
		Context: call.Context,
	}, call.Approved)

	threadID := extractThreadID(call.Context)
	rec := auditRecord{
		TS:       h.now().UTC().Format(time.RFC3339Nano),
		PluginID: pluginID,
		Kind:     "tool",
		Name:     call.Name,
		ThreadID: threadID,
		OK:       perr == nil,
	}
	if perr != nil {
		rec.Error = string(perr.Code)
	}
	h.audit.record(rec)
	return res, perr
}

func extractThreadID(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var obj struct {
		ThreadID string `json:"threadId"`
	}
	if json.Unmarshal(raw, &obj) == nil {
		return obj.ThreadID
	}
	return ""
}

func (h *host) dispatchViewCall(ctx context.Context, raw json.RawMessage) (any, *protocol.Error) {
	var params viewCallParams
	if len(raw) > protocol.PluginPayloadLimit || json.Unmarshal(raw, &params) != nil {
		return nil, wireError(protocol.CodeSchemaInvalid)
	}

	var plugin *pluginEntry
	var methodName string
	var auditName string

	if params.PluginID != "" {
		if params.Method == "" {
			return nil, wireError(protocol.CodeSchemaInvalid)
		}
		h.mu.Lock()
		plugin = h.findFunctionalLocked(params.PluginID)
		if plugin == nil {
			h.mu.Unlock()
			return nil, wireError(protocol.CodePluginNotEnabled)
		}
		enabled := plugin.enabled
		hasView := plugin.load.View
		state := plugin.snapshot.State
		h.mu.Unlock()
		if !enabled || !hasView {
			return nil, wireError(protocol.CodePluginNotEnabled)
		}
		if state == "failed" {
			return nil, wireError(protocol.CodePluginFailed)
		}
		methodName = params.Method
		auditName = params.PluginID + ":" + params.Method
		if len(params.Input) == 0 {
			params.Input = json.RawMessage("{}")
		}
	} else {
		if params.Name == "" {
			return nil, wireError(protocol.CodeSchemaInvalid)
		}
		h.mu.Lock()
		tool, ok := h.tools[params.Name]
		if !ok {
			h.mu.Unlock()
			return nil, wireError(protocol.CodePluginNotEnabled)
		}
		enabled := tool.plugin.enabled
		hasView := tool.plugin.load.View
		state := tool.plugin.snapshot.State
		h.mu.Unlock()
		if !enabled || !hasView {
			return nil, wireError(protocol.CodePluginNotEnabled)
		}
		if state == "failed" {
			return nil, wireError(protocol.CodePluginFailed)
		}
		input, err := jsonschema.UnmarshalJSON(bytes.NewReader(params.Input))
		if err != nil || tool.schema.Validate(input) != nil {
			return nil, wireError(protocol.CodeSchemaInvalid)
		}
		plugin = tool.plugin
		methodName = tool.workerName
		auditName = params.Name
	}

	res, perr := h.invokePlugin(ctx, plugin, protocol.PluginInvokeRequest{
		Kind:  "view",
		Name:  methodName,
		Input: params.Input,
	}, false)

	rec := auditRecord{
		TS:       h.now().UTC().Format(time.RFC3339Nano),
		PluginID: plugin.manifest.ID,
		Kind:     "view",
		Name:     auditName,
		OK:       perr == nil,
	}
	if perr != nil {
		rec.Error = string(perr.Code)
	}
	h.audit.record(rec)
	return res, perr
}

func (h *host) getViewAsset(params viewAssetParams) (any, *protocol.Error) {
	h.mu.Lock()
	p := h.findFunctionalLocked(params.PluginID)
	if p == nil || !p.enabled {
		h.mu.Unlock()
		return nil, wireError(protocol.CodePluginNotEnabled)
	}
	h.mu.Unlock()

	p.assetMu.RLock()
	defer p.assetMu.RUnlock()

	h.mu.Lock()
	if p.uninstalled || h.findFunctionalLocked(params.PluginID) != p || !p.enabled {
		h.mu.Unlock()
		return nil, wireError(protocol.CodePluginNotEnabled)
	}
	var view *plugins.View
	for i := range p.manifest.Contributes.Views {
		if p.manifest.Contributes.Views[i].ID == params.ViewID {
			v := p.manifest.Contributes.Views[i]
			view = &v
			break
		}
	}
	pluginDir := p.dir
	h.mu.Unlock()

	if view == nil {
		return nil, wireError(protocol.CodePathUnresolved)
	}

	rel := view.Entry
	if params.AssetPath != "" {
		if strings.Contains(params.AssetPath, "\x00") || strings.Contains(params.AssetPath, "\\") || strings.HasPrefix(params.AssetPath, "/") || filepath.IsAbs(params.AssetPath) || path.IsAbs(params.AssetPath) {
			return nil, wireError(protocol.CodeScopeEscape)
		}
		for _, seg := range strings.Split(params.AssetPath, "/") {
			if seg == ".." {
				return nil, wireError(protocol.CodeScopeEscape)
			}
		}
		cleaned := path.Clean(params.AssetPath)
		if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
			return nil, wireError(protocol.CodeScopeEscape)
		}
		if !strings.HasPrefix(cleaned, "ui/") {
			cleaned = path.Clean(path.Join(path.Dir(view.Entry), cleaned))
		}
		if !strings.HasPrefix(cleaned, "ui/") || cleaned == "ui/" {
			return nil, wireError(protocol.CodeScopeEscape)
		}
		rel = cleaned
	}

	root, err := os.OpenRoot(pluginDir)
	if err != nil {
		return nil, wireError(protocol.CodePathUnresolved)
	}
	defer root.Close()

	if perr := rejectSymlinkComponents(root, rel, true); perr != nil {
		return nil, perr
	}
	info, err := root.Lstat(rel)
	if err != nil {
		return nil, mapRootError(err)
	}
	if info.Mode()&fs.ModeSymlink != 0 {
		return nil, wireError(protocol.CodeScopeEscape)
	}
	if info.IsDir() {
		return nil, failure(protocol.CodeSchemaInvalid, "is_directory")
	}
	if info.Size() > maxViewAssetBytes {
		return nil, wireError(protocol.CodeQuotaExceeded)
	}
	file, err := root.Open(rel)
	if err != nil {
		return nil, mapRootError(err)
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, maxViewAssetBytes+1))
	if err != nil {
		return nil, mapRootError(err)
	}
	if len(data) > maxViewAssetBytes {
		return nil, wireError(protocol.CodeQuotaExceeded)
	}

	return map[string]any{
		"contentType": contentTypeForAsset(rel),
		"bodyBase64":  base64.StdEncoding.EncodeToString(data),
	}, nil
}

func contentTypeForAsset(rel string) string {
	switch strings.ToLower(path.Ext(rel)) {
	case ".html", ".htm":
		return "text/html; charset=utf-8"
	case ".js", ".mjs":
		return "text/javascript; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	case ".json":
		return "application/json; charset=utf-8"
	case ".svg":
		return "image/svg+xml"
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".webp":
		return "image/webp"
	default:
		if detected := mime.TypeByExtension(path.Ext(rel)); detected != "" {
			return detected
		}
		return "application/octet-stream"
	}
}

func pluginDeclaresContextKind(p *pluginEntry, kind string) bool {
	if kind == "" {
		return len(p.manifest.Contributes.ContextKinds) > 0
	}
	for _, ck := range p.manifest.Contributes.ContextKinds {
		if ck.Kind == kind {
			return true
		}
	}
	return false
}

func (h *host) contextSearch(ctx context.Context, params contextSearchParams) (any, *protocol.Error) {
	limit := params.Limit
	if limit <= 0 {
		limit = 20
	}
	if limit > 50 {
		limit = 50
	}

	h.mu.Lock()
	var targets []*pluginEntry
	if params.PluginID != "" {
		p := h.findFunctionalLocked(params.PluginID)
		if p == nil || !p.enabled {
			h.mu.Unlock()
			return nil, wireError(protocol.CodePluginNotEnabled)
		}
		if p.snapshot.State == "failed" {
			h.mu.Unlock()
			return nil, wireError(protocol.CodePluginFailed)
		}
		if !slices.Contains(p.grantedCapabilities, "context") || !pluginDeclaresContextKind(p, params.Kind) {
			h.mu.Unlock()
			return nil, wireError(protocol.CodeCapabilityDenied)
		}
		targets = []*pluginEntry{p}
	} else {
		for _, p := range h.plugins {
			if p.enabled && p.snapshot.State != "failed" && slices.Contains(p.grantedCapabilities, "context") && pluginDeclaresContextKind(p, params.Kind) {
				targets = append(targets, p)
			}
		}
	}
	h.mu.Unlock()

	results := make([]contextSearchItem, 0)
	for _, p := range targets {
		if len(results) >= limit {
			break
		}
		inputBytes, _ := json.Marshal(map[string]any{
			"kind":  params.Kind,
			"query": params.Query,
			"limit": limit - len(results),
		})
		raw, perr := h.invokePlugin(ctx, p, protocol.PluginInvokeRequest{
			Kind:  "context",
			Name:  "search",
			Input: inputBytes,
		}, false)
		h.audit.record(auditRecord{
			TS:       h.now().UTC().Format(time.RFC3339Nano),
			PluginID: p.manifest.ID,
			Kind:     "context",
			Name:     "search",
			OK:       perr == nil,
			Error:    errorCodeOf(perr),
		})
		if perr != nil {
			if params.PluginID != "" {
				return nil, perr
			}
			continue
		}
		items := parseContextItems(raw, p, params.Kind)
		for _, item := range items {
			results = append(results, item)
			if len(results) >= limit {
				break
			}
		}
	}
	return results, nil
}

func parseContextItems(raw json.RawMessage, p *pluginEntry, fallbackKind string) []contextSearchItem {
	type wireItem struct {
		Kind        string          `json:"kind"`
		ID          string          `json:"id"`
		Label       string          `json:"label"`
		Description string          `json:"description"`
		Meta        json.RawMessage `json:"meta,omitempty"`
	}
	var list []wireItem
	if json.Unmarshal(raw, &list) != nil {
		var wrapped struct {
			Items []wireItem `json:"items"`
		}
		if json.Unmarshal(raw, &wrapped) != nil {
			return nil
		}
		list = wrapped.Items
	}
	defaultKind := fallbackKind
	if defaultKind == "" && len(p.manifest.Contributes.ContextKinds) > 0 {
		defaultKind = p.manifest.Contributes.ContextKinds[0].Kind
	}
	out := make([]contextSearchItem, 0, len(list))
	for _, w := range list {
		if w.ID == "" {
			continue
		}
		kind := w.Kind
		if kind == "" {
			kind = defaultKind
		}
		out = append(out, contextSearchItem{
			PluginID:    p.manifest.ID,
			Kind:        kind,
			ID:          w.ID,
			Label:       w.Label,
			Description: w.Description,
			Meta:        w.Meta,
		})
	}
	return out
}

func (h *host) contextResolve(ctx context.Context, params contextResolveParams) (any, *protocol.Error) {
	h.mu.Lock()
	p := h.findFunctionalLocked(params.PluginID)
	if p == nil || !p.enabled {
		h.mu.Unlock()
		return nil, wireError(protocol.CodePluginNotEnabled)
	}
	if p.snapshot.State == "failed" {
		h.mu.Unlock()
		return nil, wireError(protocol.CodePluginFailed)
	}
	if !slices.Contains(p.grantedCapabilities, "context") || !pluginDeclaresContextKind(p, params.Kind) {
		h.mu.Unlock()
		return nil, wireError(protocol.CodeCapabilityDenied)
	}
	h.mu.Unlock()

	inputBytes, _ := json.Marshal(map[string]any{
		"kind": params.Kind,
		"id":   params.ID,
	})
	raw, perr := h.invokePlugin(ctx, p, protocol.PluginInvokeRequest{
		Kind:  "context",
		Name:  "resolve",
		Input: inputBytes,
	}, false)
	h.audit.record(auditRecord{
		TS:       h.now().UTC().Format(time.RFC3339Nano),
		PluginID: p.manifest.ID,
		Kind:     "context",
		Name:     "resolve",
		OK:       perr == nil,
		Error:    errorCodeOf(perr),
	})
	return raw, perr
}

func (h *host) contextSuggest(ctx context.Context, params contextSuggestParams) (any, *protocol.Error) {
	h.mu.Lock()
	var targets []*pluginEntry
	if params.PluginID != "" {
		p := h.findFunctionalLocked(params.PluginID)
		if p == nil || !p.enabled {
			h.mu.Unlock()
			return nil, wireError(protocol.CodePluginNotEnabled)
		}
		if p.snapshot.State == "failed" {
			h.mu.Unlock()
			return nil, wireError(protocol.CodePluginFailed)
		}
		if !slices.Contains(p.grantedCapabilities, "context") || len(p.manifest.Contributes.ContextKinds) == 0 {
			h.mu.Unlock()
			return nil, wireError(protocol.CodeCapabilityDenied)
		}
		targets = []*pluginEntry{p}
	} else {
		for _, p := range h.plugins {
			if p.enabled && p.snapshot.State != "failed" && slices.Contains(p.grantedCapabilities, "context") && len(p.manifest.Contributes.ContextKinds) > 0 {
				targets = append(targets, p)
			}
		}
	}
	h.mu.Unlock()

	inputBytes, _ := json.Marshal(map[string]any{"text": params.Text})
	if params.PluginID != "" {
		p := targets[0]
		raw, perr := h.invokePlugin(ctx, p, protocol.PluginInvokeRequest{
			Kind:  "context",
			Name:  "suggest",
			Input: inputBytes,
		}, false)
		h.audit.record(auditRecord{
			TS:       h.now().UTC().Format(time.RFC3339Nano),
			PluginID: p.manifest.ID,
			Kind:     "context",
			Name:     "suggest",
			OK:       perr == nil,
			Error:    errorCodeOf(perr),
		})
		if perr != nil {
			return nil, perr
		}
		return parseContextItems(raw, p, ""), nil
	}

	results := make([]contextSearchItem, 0)
	for _, p := range targets {
		raw, perr := h.invokePlugin(ctx, p, protocol.PluginInvokeRequest{
			Kind:  "context",
			Name:  "suggest",
			Input: inputBytes,
		}, false)
		h.audit.record(auditRecord{
			TS:       h.now().UTC().Format(time.RFC3339Nano),
			PluginID: p.manifest.ID,
			Kind:     "context",
			Name:     "suggest",
			OK:       perr == nil,
			Error:    errorCodeOf(perr),
		})
		if perr != nil {
			continue
		}
		results = append(results, parseContextItems(raw, p, "")...)
	}
	return results, nil
}

func errorCodeOf(err *protocol.Error) string {
	if err == nil {
		return ""
	}
	return string(err.Code)
}

func (h *host) invokePlugin(ctx context.Context, plugin *pluginEntry, req protocol.PluginInvokeRequest, approved bool) (json.RawMessage, *protocol.Error) {
	plugin.opMu.Lock()
	defer plugin.opMu.Unlock()
	return h.invokePluginLocked(ctx, plugin, req, approved)
}

func (h *host) invokePluginLocked(ctx context.Context, plugin *pluginEntry, req protocol.PluginInvokeRequest, approved bool) (json.RawMessage, *protocol.Error) {
	h.mu.Lock()
	if plugin.uninstalled || !plugin.enabled || h.findFunctionalLocked(plugin.manifest.ID) != plugin {
		h.mu.Unlock()
		return nil, wireError(protocol.CodePluginNotEnabled)
	}
	if plugin.snapshot.State == "failed" {
		h.mu.Unlock()
		return nil, wireError(protocol.CodePluginFailed)
	}
	if req.Kind == "schedule" && !slices.Contains(plugin.grantedCapabilities, "schedule") {
		h.mu.Unlock()
		return nil, wireError(protocol.CodeCapabilityDenied)
	}
	if req.Kind == "view" && !plugin.load.View {
		h.mu.Unlock()
		return nil, wireError(protocol.CodePluginNotEnabled)
	}
	if req.Kind == "context" && !slices.Contains(plugin.grantedCapabilities, "context") {
		h.mu.Unlock()
		return nil, wireError(protocol.CodeCapabilityDenied)
	}
	w := plugin.worker
	if w == nil {
		plugin.snapshot.State = "starting"
	}
	h.mu.Unlock()

	if w == nil {
		started, err := startWorker(ctx, h.executable, h.codec, plugin, h)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			h.recordCrash(plugin, err.Error())
			return nil, wireError(protocol.CodePluginFailed)
		}
		h.mu.Lock()
		plugin.worker = started
		plugin.snapshot.State = "running"
		plugin.snapshot.Error = ""
		plugin.lastUsed = h.now()
		h.mu.Unlock()
		w = started
	}

	plugin.activeCallApproved = approved
	output, err := w.invoke(ctx, req)
	plugin.activeCallApproved = false

	if err != nil {
		var failure *protocol.Error
		if errors.As(err, &failure) && failure.Code != protocol.CodePluginTimeout {
			h.mu.Lock()
			plugin.lastUsed = h.now()
			h.mu.Unlock()
			return nil, failure
		}
		w.close()
		h.mu.Lock()
		plugin.worker = nil
		h.mu.Unlock()
		h.recordCrash(plugin, err.Error())
		if failure != nil {
			return nil, failure
		}
		fmt.Fprintln(os.Stderr, err)
		return nil, wireError(protocol.CodePluginFailed)
	}

	h.mu.Lock()
	plugin.lastUsed = h.now()
	h.mu.Unlock()
	return output, nil
}

func (h *host) recordCrash(plugin *pluginEntry, reason string) {
	now := h.now()
	cutoff := now.Add(-crashWindow)

	h.mu.Lock()
	kept := plugin.crashes[:0]
	for _, at := range plugin.crashes {
		if at.After(cutoff) {
			kept = append(kept, at)
		}
	}
	kept = append(kept, now)
	plugin.crashes = kept

	tripped := len(plugin.crashes) >= crashThreshold
	if tripped {
		plugin.snapshot.State = "failed"
		plugin.snapshot.Error = fmt.Sprintf("plugin crashed %d times in 10 minutes: %s", len(plugin.crashes), reason)
		h.rebuildCatalogLocked()
	} else {
		plugin.snapshot.State = "stopped"
	}
	h.mu.Unlock()

	if tripped {
		h.emitCurrentSnapshot()
	}
}
