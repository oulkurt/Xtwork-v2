package plugins

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	jsonv2 "encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"path"
	"strings"
	"sync"
	"unicode"

	v1 "github.com/oulkurt/Xtwork-v2/plugin-host/protocol/v1"
	v2 "github.com/oulkurt/Xtwork-v2/plugin-host/protocol/v2"
	"github.com/santhosh-tekuri/jsonschema/v6"
)

var ErrInvalid = errors.New("plugin manifest invalid")

const maxFiles = 512
const maxBytes = 16 << 20

type Manifest struct {
	ID           string        `json:"id"`
	Name         string        `json:"name"`
	Version      string        `json:"version"`
	API          int           `json:"api"`
	Kind         string        `json:"kind"`
	Description  string        `json:"description"`
	Icon         string        `json:"icon"`
	Worker       string        `json:"worker,omitempty"`
	Capabilities []string      `json:"capabilities,omitempty"`
	Permissions  *Permissions  `json:"permissions,omitempty"`
	Contributes  Contributions `json:"contributes"`
}
type Permissions struct {
	HTTPOrigins     []string  `json:"httpOrigins,omitempty"`
	ExternalOrigins []string  `json:"externalOrigins,omitempty"`
	Channel         *Channel  `json:"channel,omitempty"`
	Provides        []Service `json:"provides,omitempty"`
	Uses            []Service `json:"uses,omitempty"`
}

type Channel struct {
	BaseURL string   `json:"baseUrl"`
	Models  []string `json:"models"`
}

type Service struct {
	PluginID string `json:"pluginId"`
	Method   string `json:"method"`
}

func (m Manifest) PermissionKey() string {
	if m.Permissions == nil {
		return ""
	}
	data, _ := json.Marshal([]any{m.ID, m.Capabilities, m.Permissions})
	return fmt.Sprintf("%x", sha256.Sum256(data))
}

func ScopedCapability(c string) bool {
	switch c {
	case "network.http", "openExternal", "channels.write", "services.provide", "services.call":
		return true
	}
	return false
}

func (m Manifest) validatePermissions(problems *diagnostics) {
	var scope Permissions
	if m.Permissions != nil {
		scope = *m.Permissions
	}
	for _, item := range []struct {
		capability, field string
		present           bool
	}{
		{"network.http", "httpOrigins", len(scope.HTTPOrigins) > 0},
		{"openExternal", "externalOrigins", len(scope.ExternalOrigins) > 0},
		{"channels.write", "channel", scope.Channel != nil},
		{"services.provide", "provides", len(scope.Provides) > 0},
		{"services.call", "uses", len(scope.Uses) > 0},
	} {
		if item.present != contains(m.Capabilities, item.capability) {
			problems.add("plugin.json", "/permissions/"+item.field, "Declare "+item.capability+" and permissions."+item.field+" together.")
		}
	}
	if (len(scope.ExternalOrigins) > 0 || scope.Channel != nil) && len(m.Contributes.Views) == 0 {
		problems.add("plugin.json", "/contributes/views", "External links and channel writes require a view.")
	}
	checkOrigin := func(origin string) {
		for _, suffix := range []string{".localhost", ".local", ".internal", ".home.arpa", ".onion"} {
			if strings.HasSuffix(origin, suffix) {
				problems.add("plugin.json", "/permissions", "Use a public HTTPS origin.")
			}
		}
	}
	for _, origins := range [][]string{scope.HTTPOrigins, scope.ExternalOrigins} {
		for _, origin := range origins {
			checkOrigin(origin)
		}
	}
	if scope.Channel != nil {
		host, _, _ := strings.Cut(strings.TrimPrefix(scope.Channel.BaseURL, "https://"), "/")
		checkOrigin(host)
		if len(host) > 253 {
			problems.add("plugin.json", "/permissions/channel/baseUrl", "Host name is too long.")
		}
	}
	for _, services := range [][]Service{scope.Provides, scope.Uses} {
		for _, service := range services {
			if service.PluginID == m.ID {
				problems.add("plugin.json", "/permissions", "A service must name a different plugin.")
			}
		}
	}
}

type Contributions struct {
	Tools        []Tool        `json:"tools,omitempty"`
	Views        []View        `json:"views,omitempty"`
	ContextKinds []ContextKind `json:"contextKinds,omitempty"`
	Theme        *Theme        `json:"theme,omitempty"`
}

type ContextKind struct {
	Kind        string `json:"kind"`
	Label       string `json:"label"`
	Mentionable bool   `json:"mentionable"`
}

type Theme struct {
	ID     string            `json:"id"`
	Tokens map[string]string `json:"tokens"`
}
type Tool struct {
	Name        string          `json:"name"`
	Title       string          `json:"title"`
	Description string          `json:"description"`
	InputSchema json.RawMessage `json:"inputSchema"`
	Confirm     bool            `json:"confirm,omitempty"`
	ReadOnly    bool            `json:"readOnly,omitempty"`
	Surface     string          `json:"surface,omitempty"`
}
type View struct {
	ID             string `json:"id"`
	Title          string `json:"title"`
	ShortTitle     string `json:"shortTitle,omitempty"`
	Placement      string `json:"placement"`
	DefaultSurface string `json:"defaultSurface,omitempty"`
	Entry          string `json:"entry"`
}

type noNetwork struct{}

func (noNetwork) Load(string) (any, error) { return nil, ErrInvalid }

var (
	manifestSchemaV1Once sync.Once
	manifestSchemaV1     *jsonschema.Schema
	manifestSchemaV1Err  error
	manifestSchemaV2Once sync.Once
	manifestSchemaV2     *jsonschema.Schema
	manifestSchemaV2Err  error
)

func compileManifestSchema(api int) (*jsonschema.Schema, error) {
	schemas := v1.Schemas
	resource := "urn:xtwork:protocol:v1:plugin-manifest"
	if api == 2 {
		schemas = v2.Schemas
		resource = "urn:xtwork:protocol:v2:plugin-manifest"
	}
	schemaData, err := schemas.ReadFile("plugin-manifest.schema.json")
	if err != nil {
		return nil, err
	}
	doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(schemaData))
	if err != nil {
		return nil, err
	}
	compiler := jsonschema.NewCompiler()
	compiler.DefaultDraft(jsonschema.Draft2020)
	compiler.UseLoader(noNetwork{})
	if err = compiler.AddResource(resource, doc); err != nil {
		return nil, err
	}
	return compiler.Compile(resource)
}

func newManifestSchema(api int) (*jsonschema.Schema, error) {
	if api == 2 {
		manifestSchemaV2Once.Do(func() {
			manifestSchemaV2, manifestSchemaV2Err = compileManifestSchema(2)
		})
		return manifestSchemaV2, manifestSchemaV2Err
	}
	manifestSchemaV1Once.Do(func() {
		manifestSchemaV1, manifestSchemaV1Err = compileManifestSchema(1)
	})
	return manifestSchemaV1, manifestSchemaV1Err
}

func Validate(files fs.FS) (Manifest, error) {
	manifestFile, err := files.Open("plugin.json")
	if err != nil {
		return Manifest{}, err
	}
	raw, err := readBounded(manifestFile, maxBytes)
	closeErr := manifestFile.Close()
	if err != nil {
		return Manifest{}, err
	}
	if closeErr != nil {
		return Manifest{}, closeErr
	}
	var header struct {
		API int `json:"api"`
	}
	if err := json.Unmarshal(raw, &header); err != nil {
		return Manifest{}, err
	}
	schema, err := newManifestSchema(header.API)
	if err != nil {
		return Manifest{}, err
	}
	return validateManifest(files, schema, raw)
}

type Diagnostic struct {
	File    string `json:"file"`
	Pointer string `json:"pointer"`
	Message string `json:"message"`
}

type DiagnosticError struct{ Diagnostics []Diagnostic }

func (e *DiagnosticError) Error() string {
	return fmt.Sprintf("%s (%d diagnostics)", ErrInvalid, len(e.Diagnostics))
}
func (e *DiagnosticError) Unwrap() error { return ErrInvalid }

type diagnostics struct {
	items []Diagnostic
	count int
}

func (d *diagnostics) add(file, pointer, message string) {
	if runes := []rune(message); len(runes) > 500 {
		message = string(runes[:500])
	}
	d.count++
	if len(d.items) < 50 {
		d.items = append(d.items, Diagnostic{File: file, Pointer: pointer, Message: message})
	}
}
func (d *diagnostics) err() error {
	if d.count == 0 {
		return nil
	}
	if d.count > 50 {
		d.items[49] = Diagnostic{Message: fmt.Sprintf("%d more diagnostics omitted.", d.count-49)}
	}
	return &DiagnosticError{Diagnostics: d.items}
}
func validateManifest(files fs.FS, schema *jsonschema.Schema, raw []byte) (Manifest, error) {
	var result Manifest
	var problems diagnostics
	count, total := 0, int64(0)
	walkErr := fs.WalkDir(files, ".", func(name string, entry fs.DirEntry, err error) error {
		if err != nil {
			problems.add(name, "", "Cannot read directory entry.")
			return nil
		}
		if entry.Type()&fs.ModeSymlink != 0 {
			problems.add(name, "", "Symbolic links are not allowed.")
			return nil
		}
		if entry.IsDir() {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			problems.add(name, "", "Cannot read file information.")
			return nil
		}
		if !info.Mode().IsRegular() {
			problems.add(name, "", "Only regular files are allowed.")
			return nil
		}
		count++
		total += info.Size()
		return nil
	})
	if walkErr != nil {
		problems.add(".", "", "Cannot read plugin directory.")
	}
	if count > maxFiles {
		problems.add(".", "", "Plugin exceeds the 512 file limit.")
	}
	if total > maxBytes {
		problems.add(".", "", "Plugin exceeds the 16 MiB limit.")
	}
	if raw == nil {
		manifest, err := files.Open("plugin.json")
		if err != nil {
			problems.add("plugin.json", "", "Cannot read plugin.json.")
			return Manifest{}, problems.err()
		}
		var readErr error
		raw, readErr = readBounded(manifest, maxBytes)
		closeErr := manifest.Close()
		if readErr != nil || closeErr != nil {
			problems.add("plugin.json", "", "Cannot read manifest within the size limit.")
			return Manifest{}, problems.err()
		}
	}
	var syntax any
	if err := json.Unmarshal(raw, &syntax); err != nil {
		var se *json.SyntaxError
		if errors.As(err, &se) {
			offset := int(se.Offset) - 1
			if offset < 0 {
				offset = 0
			}
			if offset > len(raw) {
				offset = len(raw)
			}
			line := bytes.Count(raw[:offset], []byte("\n")) + 1
			last := bytes.LastIndexByte(raw[:offset], '\n')
			problems.add("plugin.json", "", fmt.Sprintf("Invalid JSON at line %d, column %d: %s", line, offset-last, se.Error()))
		} else {
			problems.add("plugin.json", "", "Invalid JSON: "+err.Error())
		}
		return Manifest{}, problems.err()
	}
	value, err := jsonschema.UnmarshalJSON(bytes.NewReader(raw))
	if err != nil {
		problems.add("plugin.json", "", "Invalid JSON: "+err.Error())
		return Manifest{}, problems.err()
	}
	if err = schema.Validate(value); err != nil {
		var validation *jsonschema.ValidationError
		if errors.As(err, &validation) {
			output := validation.BasicOutput()
			for _, unit := range output.Errors {
				if unit.Error != nil {
					problems.add("plugin.json", unit.InstanceLocation, unit.Error.String())
				}
			}
		} else {
			problems.add("plugin.json", "", err.Error())
		}
	}
	if err = jsonv2.Unmarshal(raw, &result, jsonv2.RejectUnknownMembers(true)); err != nil {
		problems.add("plugin.json", "", "Manifest structure is invalid: "+err.Error())
		return Manifest{}, problems.err()
	}
	result.validatePermissions(&problems)
	if isReservedBuiltinPluginID(result.ID) {
		problems.add("plugin.json", "/id", "Plugin id collides with a reserved built-in namespace.")
	}
	if result.API == 1 {
		result.Kind = "functional"
	}
	if result.Worker != "" && requireFile(files, result.Worker) != nil {
		problems.add("plugin.json", "/worker", "Worker file is missing or invalid.")
	}
	toolNames, viewIDs := map[string]bool{}, map[string]bool{}
	for i, tool := range result.Contributes.Tools {
		base := fmt.Sprintf("/contributes/tools/%d", i)
		if len(tool.InputSchema) > 16*1024 {
			problems.add("plugin.json", base+"/inputSchema", "Input schema exceeds 16 KiB.")
		}
		if len(result.ID)+2+len(tool.Name) > 64 {
			problems.add("plugin.json", base+"/name", "Model tool name exceeds 64 characters.")
		}
		if toolNames[tool.Name] {
			problems.add("plugin.json", base+"/name", "Duplicate tool name.")
		}
		toolNames[tool.Name] = true
		if !englishDescription(tool.Description) {
			problems.add("plugin.json", base+"/description", "Description must not contain non-ASCII letters.")
		}
	}
	if len(result.Contributes.Tools) > 0 && !contains(result.Capabilities, "agent.tools") {
		problems.add("plugin.json", "/capabilities", "Tools require agent.tools capability.")
	}
	for i, view := range result.Contributes.Views {
		base := fmt.Sprintf("/contributes/views/%d", i)
		width := 0
		for _, r := range view.ShortTitle {
			width++
			if r > 127 {
				width++
			}
		}
		if width > 8 {
			problems.add("plugin.json", base+"/shortTitle", "Use up to four full-width or eight ASCII characters.")
		}
		if viewIDs[view.ID] {
			problems.add("plugin.json", base+"/id", "Duplicate view id.")
		}
		viewIDs[view.ID] = true
		if view.Entry != "" && requireFile(files, view.Entry) != nil {
			problems.add("plugin.json", base+"/entry", "View entry file is missing or invalid.")
		}
	}
	if len(result.Contributes.ContextKinds) > 0 && !contains(result.Capabilities, "context") {
		problems.add("plugin.json", "/capabilities", "Context kinds require context capability.")
	}
	contextKindsSeen := map[string]bool{}
	for i, ck := range result.Contributes.ContextKinds {
		base := fmt.Sprintf("/contributes/contextKinds/%d", i)
		if isBuiltinContextKind(ck.Kind) {
			problems.add("plugin.json", base+"/kind", "Context kind collides with a built-in kind.")
		}
		if ck.Kind != result.ID && !strings.HasPrefix(ck.Kind, result.ID+"-") {
			problems.add("plugin.json", base+"/kind", "Context kind must equal plugin id or start with plugin id and '-'.")
		}
		if contextKindsSeen[ck.Kind] {
			problems.add("plugin.json", base+"/kind", "Duplicate context kind.")
		}
		contextKindsSeen[ck.Kind] = true
	}
	if err := problems.err(); err != nil {
		return Manifest{}, err
	}
	return result, nil
}

func isReservedBuiltinPluginID(id string) bool {
	switch id {
	case "im", "app", "team", "navigator", "extmcp":
		return true
	default:
		return false
	}
}

func isBuiltinContextKind(kind string) bool {
	switch kind {
	case "image", "file", "terminal", "element", "preview-annotation", "review-comment", "mention", "skill", "thread", "environment", "response":
		return true
	default:
		return false
	}
}
func requireFile(fsys fs.FS, name string) error {
	if !fs.ValidPath(name) || strings.Contains(name, "\\") || path.Clean(name) != name {
		return ErrInvalid
	}
	file, err := fsys.Open(name)
	if err != nil {
		return err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return ErrInvalid
	}
	return nil
}
func contains(values []string, value string) bool {
	for _, v := range values {
		if v == value {
			return true
		}
	}
	return false
}
func readBounded(r io.Reader, max int64) ([]byte, error) {
	b, err := io.ReadAll(io.LimitReader(r, max+1))
	if err != nil || int64(len(b)) > max {
		return nil, fmt.Errorf("%w: size", ErrInvalid)
	}
	return b, nil
}

func englishDescription(text string) bool {
	for _, r := range text {
		if r > unicode.MaxASCII && unicode.IsLetter(r) {
			return false
		}
	}
	return true
}
