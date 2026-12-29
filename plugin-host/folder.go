package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"encoding/json/jsontext"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/oulkurt/Xtwork-v2/plugin-host/internal/protocol"
)

const (
	folderMaxFileBytes = 256 << 10
	folderMaxEntries   = 500
	folderDefaultLimit = 50
)

type pluginFolder struct {
	mu   sync.RWMutex
	path string
}

var folderTmpSeq atomic.Uint64

func newPluginFolder(folderPath string) *pluginFolder {
	return &pluginFolder{path: folderPath}
}

func (f *pluginFolder) setPath(folderPath string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.path = folderPath
}

func (f *pluginFolder) getPath() string {
	f.mu.RLock()
	defer f.mu.RUnlock()
	return f.path
}

func (f *pluginFolder) call(method string, params jsontext.Value, approved bool) (jsontext.Value, *protocol.Error) {
	switch method {
	case "status":
		if _, ok := arguments(params, 0, 0); !ok {
			return nil, failure(protocol.CodeSchemaInvalid, "")
		}
		folderPath := f.getPath()
		if folderPath == "" {
			return resultJSON(map[string]any{"connected": false})
		}
		return resultJSON(map[string]any{"connected": true, "path": folderPath})
	case "list":
		args, ok := arguments(params, 0, 2)
		if !ok {
			return nil, failure(protocol.CodeSchemaInvalid, "")
		}
		prefix := ""
		if len(args) >= 1 && string(args[0]) != "null" {
			p, valid := stringArg(args[0])
			if !valid {
				return nil, failure(protocol.CodeSchemaInvalid, "")
			}
			prefix = p
		}
		limit := folderMaxEntries
		if len(args) >= 2 && string(args[1]) != "null" {
			var opts struct {
				Limit int `json:"limit"`
			}
			if json.Unmarshal(args[1], &opts) != nil {
				return nil, failure(protocol.CodeSchemaInvalid, "")
			}
			if opts.Limit > 0 && opts.Limit < limit {
				limit = opts.Limit
			}
		}
		return f.list(prefix, limit)
	case "read":
		args, ok := arguments(params, 1, 1)
		if !ok {
			return nil, failure(protocol.CodeSchemaInvalid, "")
		}
		relPath, ok := stringArg(args[0])
		if !ok {
			return nil, failure(protocol.CodeSchemaInvalid, "")
		}
		return f.read(relPath)
	case "search":
		args, ok := arguments(params, 1, 2)
		if !ok {
			return nil, failure(protocol.CodeSchemaInvalid, "")
		}
		query, ok := stringArg(args[0])
		if !ok {
			return nil, failure(protocol.CodeSchemaInvalid, "")
		}
		limit := folderDefaultLimit
		if len(args) >= 2 && string(args[1]) != "null" {
			var opts struct {
				Limit int `json:"limit"`
			}
			if json.Unmarshal(args[1], &opts) != nil {
				return nil, failure(protocol.CodeSchemaInvalid, "")
			}
			if opts.Limit > 0 {
				limit = min(opts.Limit, folderMaxEntries)
			}
		}
		return f.search(query, limit)
	case "write":
		if !approved {
			return nil, wireError(protocol.CodeCapabilityDenied)
		}
		args, ok := arguments(params, 3, 3)
		if !ok {
			return nil, failure(protocol.CodeSchemaInvalid, "")
		}
		relPath, ok := stringArg(args[0])
		if !ok {
			return nil, failure(protocol.CodeSchemaInvalid, "")
		}
		content, ok := stringArg(args[1])
		if !ok {
			return nil, failure(protocol.CodeSchemaInvalid, "")
		}
		expectedSha256, ok := stringArg(args[2])
		if !ok {
			return nil, failure(protocol.CodeSchemaInvalid, "")
		}
		return f.write(relPath, content, expectedSha256)
	default:
		return nil, failure(protocol.CodeSchemaInvalid, "")
	}
}

func cleanRelativeFolderPath(raw string, allowRoot bool) (string, *protocol.Error) {
	if strings.Contains(raw, "\x00") || strings.Contains(raw, "\\") {
		return "", wireError(protocol.CodeScopeEscape)
	}
	if strings.HasPrefix(raw, "/") || filepath.IsAbs(raw) || path.IsAbs(raw) {
		return "", wireError(protocol.CodeScopeEscape)
	}
	if raw == "" {
		if allowRoot {
			return ".", nil
		}
		return "", wireError(protocol.CodeSchemaInvalid)
	}
	for _, seg := range strings.Split(raw, "/") {
		if seg == ".." {
			return "", wireError(protocol.CodeScopeEscape)
		}
	}
	cleaned := path.Clean(raw)
	if cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return "", wireError(protocol.CodeScopeEscape)
	}
	if cleaned == "." {
		if allowRoot {
			return ".", nil
		}
		return "", wireError(protocol.CodeSchemaInvalid)
	}
	if !fs.ValidPath(cleaned) {
		return "", wireError(protocol.CodeScopeEscape)
	}
	return cleaned, nil
}

func isIgnoredFolderSegment(name string) bool {
	switch strings.ToLower(name) {
	case ".git", ".obsidian", ".trash":
		return true
	default:
		return false
	}
}

func hasIgnoredSegment(rel string) bool {
	if rel == "." || rel == "" {
		return false
	}
	for _, seg := range strings.Split(rel, "/") {
		if isIgnoredFolderSegment(seg) {
			return true
		}
	}
	return false
}

func mapRootError(err error) *protocol.Error {
	if errors.Is(err, os.ErrNotExist) {
		return wireError(protocol.CodePathUnresolved)
	}
	return wireError(protocol.CodeScopeEscape)
}

func rejectSymlinkComponents(root *os.Root, rel string, requireExistingTarget bool) *protocol.Error {
	if rel == "." || rel == "" {
		return nil
	}
	parts := strings.Split(rel, "/")
	cur := ""
	for i, part := range parts {
		if cur == "" {
			cur = part
		} else {
			cur = cur + "/" + part
		}
		info, err := root.Lstat(cur)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				if i == len(parts)-1 && !requireExistingTarget {
					return nil
				}
				if !requireExistingTarget {
					continue
				}
				return wireError(protocol.CodePathUnresolved)
			}
			return mapRootError(err)
		}
		if info.Mode()&fs.ModeSymlink != 0 {
			return wireError(protocol.CodeScopeEscape)
		}
	}
	return nil
}

func (f *pluginFolder) openRoot() (*os.Root, *protocol.Error) {
	folderPath := f.getPath()
	if folderPath == "" {
		return nil, wireError(protocol.CodeFolderNotSelected)
	}
	root, err := os.OpenRoot(folderPath)
	if err != nil {
		return nil, wireError(protocol.CodePathUnresolved)
	}
	return root, nil
}

type folderListEntry struct {
	Path      string `json:"path"`
	Name      string `json:"name"`
	IsDir     bool   `json:"isDir"`
	Size      int64  `json:"size"`
	UpdatedAt string `json:"updatedAt"`
}

func (f *pluginFolder) list(prefix string, limit int) (jsontext.Value, *protocol.Error) {
	start, perr := cleanRelativeFolderPath(prefix, true)
	if perr != nil {
		return nil, perr
	}
	if hasIgnoredSegment(start) {
		return resultJSON(map[string]any{
			"entries":   []folderListEntry{},
			"total":     0,
			"truncated": false,
		})
	}
	root, perr := f.openRoot()
	if perr != nil {
		return nil, perr
	}
	defer root.Close()

	if start != "." {
		if perr := rejectSymlinkComponents(root, start, true); perr != nil {
			return nil, perr
		}
	}

	entries := make([]folderListEntry, 0)
	truncated := false
	errStop := errors.New("limit reached")

	walkErr := fs.WalkDir(root.FS(), start, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.Type()&fs.ModeSymlink != 0 {
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if p != "." && isIgnoredFolderSegment(d.Name()) {
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if p == start {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return nil
		}
		if info.Mode()&fs.ModeSymlink != 0 {
			return nil
		}
		if len(entries) >= limit {
			truncated = true
			return errStop
		}
		entries = append(entries, folderListEntry{
			Path:      p,
			Name:      d.Name(),
			IsDir:     d.IsDir(),
			Size:      info.Size(),
			UpdatedAt: info.ModTime().UTC().Format(time.RFC3339),
		})
		return nil
	})
	if walkErr != nil && !errors.Is(walkErr, errStop) {
		return nil, mapRootError(walkErr)
	}
	return resultJSON(map[string]any{
		"entries":   entries,
		"total":     len(entries),
		"truncated": truncated,
	})
}

func (f *pluginFolder) read(relPath string) (jsontext.Value, *protocol.Error) {
	cleaned, perr := cleanRelativeFolderPath(relPath, false)
	if perr != nil {
		return nil, perr
	}
	if hasIgnoredSegment(cleaned) {
		return nil, wireError(protocol.CodeScopeEscape)
	}
	root, perr := f.openRoot()
	if perr != nil {
		return nil, perr
	}
	defer root.Close()

	if perr := rejectSymlinkComponents(root, cleaned, true); perr != nil {
		return nil, perr
	}
	info, err := root.Lstat(cleaned)
	if err != nil {
		return nil, mapRootError(err)
	}
	if info.Mode()&fs.ModeSymlink != 0 {
		return nil, wireError(protocol.CodeScopeEscape)
	}
	if info.IsDir() {
		return nil, failure(protocol.CodeSchemaInvalid, "is_directory")
	}
	if info.Size() > folderMaxFileBytes {
		return nil, wireError(protocol.CodeQuotaExceeded)
	}
	file, err := root.Open(cleaned)
	if err != nil {
		return nil, mapRootError(err)
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, folderMaxFileBytes+1))
	if err != nil {
		return nil, mapRootError(err)
	}
	if len(data) > folderMaxFileBytes {
		return nil, wireError(protocol.CodeQuotaExceeded)
	}
	if !utf8.Valid(data) {
		return nil, failure(protocol.CodeSchemaInvalid, "not_utf8")
	}
	sum := sha256.Sum256(data)
	return resultJSON(map[string]any{
		"path":      cleaned,
		"text":      string(data),
		"sha256":    hex.EncodeToString(sum[:]),
		"size":      len(data),
		"updatedAt": info.ModTime().UTC().Format(time.RFC3339),
	})
}

type folderSearchMatch struct {
	Path      string `json:"path"`
	Title     string `json:"title"`
	Snippet   string `json:"snippet"`
	UpdatedAt string `json:"updatedAt"`
}

func (f *pluginFolder) search(query string, limit int) (jsontext.Value, *protocol.Error) {
	trimmed := strings.TrimSpace(query)
	if trimmed == "" || len(trimmed) > 500 {
		return nil, failure(protocol.CodeSchemaInvalid, "")
	}
	root, perr := f.openRoot()
	if perr != nil {
		return nil, perr
	}
	defer root.Close()

	lowerQuery := strings.ToLower(trimmed)
	matches := make([]folderSearchMatch, 0)
	scanned := 0
	total := 0

	_ = fs.WalkDir(root.FS(), ".", func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if d.Type()&fs.ModeSymlink != 0 {
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if p != "." && isIgnoredFolderSegment(d.Name()) {
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if d.IsDir() || !strings.EqualFold(path.Ext(p), ".md") {
			return nil
		}
		if scanned >= folderMaxEntries {
			return fs.SkipAll
		}
		scanned++
		info, err := d.Info()
		if err != nil || info.Mode()&fs.ModeSymlink != 0 || info.Size() > folderMaxFileBytes {
			return nil
		}
		file, err := root.Open(p)
		if err != nil {
			return nil
		}
		data, readErr := io.ReadAll(io.LimitReader(file, folderMaxFileBytes+1))
		_ = file.Close()
		if readErr != nil || len(data) > folderMaxFileBytes || !utf8.Valid(data) {
			return nil
		}
		text := string(data)
		lowerPath := strings.ToLower(p)
		lowerText := strings.ToLower(text)
		idx := strings.Index(lowerText, lowerQuery)
		pathHit := strings.Contains(lowerPath, lowerQuery)
		if idx < 0 && !pathHit {
			return nil
		}
		total++
		if len(matches) < limit {
			matches = append(matches, folderSearchMatch{
				Path:      p,
				Title:     extractMarkdownTitle(p, text),
				Snippet:   extractSnippet(text, idx, len(trimmed)),
				UpdatedAt: info.ModTime().UTC().Format(time.RFC3339),
			})
		}
		return nil
	})

	return resultJSON(map[string]any{
		"matches": matches,
		"total":   total,
	})
}

func extractMarkdownTitle(relPath, text string) string {
	for _, line := range strings.Split(text, "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "# ") {
			title := strings.TrimSpace(strings.TrimPrefix(trimmed, "# "))
			if title != "" {
				return title
			}
		}
	}
	base := path.Base(relPath)
	return strings.TrimSuffix(base, path.Ext(base))
}

func extractSnippet(text string, matchByteIdx, queryLen int) string {
	if text == "" {
		return ""
	}
	if matchByteIdx < 0 {
		runes := []rune(strings.TrimSpace(text))
		if len(runes) > 160 {
			return string(runes[:160]) + "..."
		}
		return string(runes)
	}
	start := matchByteIdx - 60
	if start < 0 {
		start = 0
	}
	for start > 0 && !utf8.RuneStart(text[start]) {
		start--
	}
	end := matchByteIdx + queryLen + 100
	if end > len(text) {
		end = len(text)
	}
	for end < len(text) && !utf8.RuneStart(text[end]) {
		end++
	}
	snippet := strings.ReplaceAll(strings.TrimSpace(text[start:end]), "\n", " ")
	if start > 0 {
		snippet = "..." + snippet
	}
	if end < len(text) {
		snippet = snippet + "..."
	}
	return snippet
}

func (f *pluginFolder) write(relPath, content, expectedSha256 string) (jsontext.Value, *protocol.Error) {
	cleaned, perr := cleanRelativeFolderPath(relPath, false)
	if perr != nil {
		return nil, perr
	}
	if len(content) > folderMaxFileBytes {
		return nil, failure(protocol.CodeQuotaExceeded, "content_too_large")
	}
	if !utf8.ValidString(content) {
		return nil, failure(protocol.CodeSchemaInvalid, "not_utf8")
	}
	if hasIgnoredSegment(cleaned) {
		return nil, wireError(protocol.CodeScopeEscape)
	}
	root, perr := f.openRoot()
	if perr != nil {
		return nil, perr
	}
	defer root.Close()

	if perr := rejectSymlinkComponents(root, cleaned, false); perr != nil {
		return nil, perr
	}

	currentSha256 := ""
	info, err := root.Lstat(cleaned)
	if err == nil {
		if info.Mode()&fs.ModeSymlink != 0 {
			return nil, wireError(protocol.CodeScopeEscape)
		}
		if info.IsDir() {
			return nil, failure(protocol.CodeSchemaInvalid, "is_directory")
		}
		if info.Size() > folderMaxFileBytes {
			return nil, wireError(protocol.CodeQuotaExceeded)
		}
		file, openErr := root.Open(cleaned)
		if openErr != nil {
			return nil, mapRootError(openErr)
		}
		existing, readErr := io.ReadAll(io.LimitReader(file, folderMaxFileBytes+1))
		_ = file.Close()
		if readErr != nil {
			return nil, mapRootError(readErr)
		}
		if len(existing) > folderMaxFileBytes {
			return nil, wireError(protocol.CodeQuotaExceeded)
		}
		sum := sha256.Sum256(existing)
		currentSha256 = hex.EncodeToString(sum[:])
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, mapRootError(err)
	}

	if currentSha256 != expectedSha256 {
		return resultJSON(map[string]any{
			"written":       false,
			"currentSha256": currentSha256,
			"path":          cleaned,
		})
	}

	parent := path.Dir(cleaned)
	if parent != "." {
		if err := root.MkdirAll(parent, 0o755); err != nil {
			return nil, mapRootError(err)
		}
	}

	tmpName := fmt.Sprintf(".xtwork-tmp-%d-%d", time.Now().UnixNano(), folderTmpSeq.Add(1))
	tmpPath := tmpName
	if parent != "." {
		tmpPath = parent + "/" + tmpName
	}
	tmpFile, err := root.OpenFile(tmpPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
	if err != nil {
		return nil, mapRootError(err)
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = root.Remove(tmpPath)
		}
	}()
	if _, err := io.WriteString(tmpFile, content); err != nil {
		_ = tmpFile.Close()
		return nil, mapRootError(err)
	}
	if err := tmpFile.Sync(); err != nil {
		_ = tmpFile.Close()
		return nil, mapRootError(err)
	}
	if err := tmpFile.Close(); err != nil {
		return nil, mapRootError(err)
	}
	if err := root.Rename(tmpPath, cleaned); err != nil {
		return nil, mapRootError(err)
	}
	cleanup = false

	newSum := sha256.Sum256([]byte(content))
	return resultJSON(map[string]any{
		"written": true,
		"sha256":  hex.EncodeToString(newSum[:]),
		"path":    cleaned,
	})
}
