package main

import (
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/oulkurt/Xtwork-v2/plugin-host/internal/plugins"
	"github.com/oulkurt/Xtwork-v2/plugin-host/internal/protocol"
)

const (
	stageMaxFiles = 512
	stageMaxBytes = 16 << 20
)

type registryFile struct {
	Plugins map[string]registryRecord `json:"plugins"`
}

type registryRecord struct {
	PluginID            string   `json:"pluginId"`
	Source              string   `json:"source"`
	SourceDir           string   `json:"sourceDir,omitempty"`
	Enabled             bool     `json:"enabled"`
	Revision            int      `json:"revision"`
	GrantedCapabilities []string `json:"grantedCapabilities"`
	FolderPath          string   `json:"folderPath,omitempty"`
}

func loadRegistry(dataDir string) (registryFile, error) {
	filename := filepath.Join(dataDir, "registry.json")
	data, err := os.ReadFile(filename)
	if errors.Is(err, os.ErrNotExist) {
		return registryFile{Plugins: make(map[string]registryRecord)}, nil
	}
	if err != nil {
		return registryFile{}, err
	}
	var reg registryFile
	if json.Unmarshal(data, &reg) != nil || reg.Plugins == nil {
		return registryFile{}, errors.New("invalid plugin registry file")
	}
	return reg, nil
}

func saveRegistry(dataDir string, reg registryFile) error {
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return err
	}
	file, err := os.CreateTemp(dataDir, ".registry-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	enc := json.NewEncoder(file)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(reg); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Sync(); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	return os.Rename(file.Name(), filepath.Join(dataDir, "registry.json"))
}

func extractTaggedPluginID(entryName, prefix string) string {
	rest := strings.TrimPrefix(entryName, prefix)
	if idx := strings.IndexByte(rest, '.'); idx > 0 {
		return rest[:idx]
	}
	return ""
}

func reconcileStagingDirs(parentDir string, reg registryFile) {
	entries, err := os.ReadDir(parentDir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		name := entry.Name()
		fullPath := filepath.Join(parentDir, name)
		switch {
		case strings.HasPrefix(name, ".staging-"):
			_ = removeDirForce(fullPath)
		case strings.HasPrefix(name, ".backup-"):
			pluginID := extractTaggedPluginID(name, ".backup-")
			if pluginID != "" {
				if _, existsInReg := reg.Plugins[pluginID]; existsInReg {
					targetDir := filepath.Join(parentDir, pluginID)
					if _, statErr := os.Lstat(targetDir); errors.Is(statErr, os.ErrNotExist) {
						if os.Rename(fullPath, targetDir) == nil {
							continue
						}
						continue
					}
				}
			}
			_ = removeDirForce(fullPath)
		case strings.HasPrefix(name, ".uninstall-"):
			pluginID := extractTaggedPluginID(name, ".uninstall-")
			if pluginID != "" {
				if _, existsInReg := reg.Plugins[pluginID]; existsInReg {
					targetDir := filepath.Join(parentDir, pluginID)
					backupDir := filepath.Join(fullPath, "plugin")
					if _, statErr := os.Lstat(targetDir); errors.Is(statErr, os.ErrNotExist) {
						if _, bakErr := os.Lstat(backupDir); bakErr == nil {
							if os.Rename(backupDir, targetDir) == nil {
								_ = removeDirForce(fullPath)
							}
							continue
						}
					}
				}
			}
			_ = removeDirForce(fullPath)
		}
	}
}

func cleanupStagingDirs(installedDir, dataDir string, reg registryFile) {
	reconcileStagingDirs(installedDir, reg)
	reconcileStagingDirs(dataDir, reg)
}

func removeDirForce(dir string) error {
	if err := os.RemoveAll(dir); err == nil {
		return nil
	}
	_ = filepath.WalkDir(dir, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if d.IsDir() {
			_ = os.Chmod(path, 0o700)
		}
		return nil
	})
	return os.RemoveAll(dir)
}

func diagnosticWireError(err error) *protocol.Error {
	var diagErr *plugins.DiagnosticError
	if errors.As(err, &diagErr) {
		wire := wireError(protocol.CodePluginManifestInvalid)
		wire.Message = diagErr.Error()
		wire.Details = map[string]any{"diagnostics": diagErr.Diagnostics}
		return wire
	}
	wire := wireError(protocol.CodePluginManifestInvalid)
	if err != nil {
		wire.Message = err.Error()
		wire.Details = map[string]any{"diagnostics": []plugins.Diagnostic{{File: "plugin.json", Message: err.Error()}}}
	}
	return wire
}

func stageAndValidatePlugin(sourceDir, installedDir string) (string, plugins.Manifest, *protocol.Error) {
	if sourceDir == "" || !filepath.IsAbs(sourceDir) {
		return "", plugins.Manifest{}, failure(protocol.CodeSchemaInvalid, "invalid_source_dir")
	}
	srcInfo, err := os.Lstat(sourceDir)
	if err != nil {
		return "", plugins.Manifest{}, wireError(protocol.CodePathUnresolved)
	}
	if srcInfo.Mode()&fs.ModeSymlink != 0 {
		return "", plugins.Manifest{}, diagnosticWireError(&plugins.DiagnosticError{
			Diagnostics: []plugins.Diagnostic{{File: ".", Message: "Symbolic links are not allowed."}},
		})
	}
	if !srcInfo.IsDir() {
		return "", plugins.Manifest{}, failure(protocol.CodeSchemaInvalid, "not_directory")
	}
	if err := os.MkdirAll(installedDir, 0o700); err != nil {
		return "", plugins.Manifest{}, failure(protocol.CodeInternalError, "install_dir_unavailable")
	}
	stagingDir, err := os.MkdirTemp(installedDir, ".staging-")
	if err != nil {
		return "", plugins.Manifest{}, failure(protocol.CodeInternalError, "staging_unavailable")
	}
	keepStaging := false
	defer func() {
		if !keepStaging {
			_ = os.RemoveAll(stagingDir)
		}
	}()

	var files int
	var totalBytes int64
	var stageProblem *plugins.DiagnosticError

	walkErr := filepath.WalkDir(sourceDir, func(srcPath string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		rel, err := filepath.Rel(sourceDir, srcPath)
		if err != nil {
			return err
		}
		if rel == "." {
			return nil
		}
		if d.Type()&fs.ModeSymlink != 0 {
			stageProblem = &plugins.DiagnosticError{
				Diagnostics: []plugins.Diagnostic{{File: filepath.ToSlash(rel), Message: "Symbolic links are not allowed."}},
			}
			return fs.SkipAll
		}
		dstPath := filepath.Join(stagingDir, rel)
		if d.IsDir() {
			return os.MkdirAll(dstPath, 0o700)
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() {
			stageProblem = &plugins.DiagnosticError{
				Diagnostics: []plugins.Diagnostic{{File: filepath.ToSlash(rel), Message: "Only regular files are allowed."}},
			}
			return fs.SkipAll
		}
		files++
		totalBytes += info.Size()
		if files > stageMaxFiles || totalBytes > stageMaxBytes {
			stageProblem = &plugins.DiagnosticError{
				Diagnostics: []plugins.Diagnostic{{File: filepath.ToSlash(rel), Message: "Plugin exceeds the file count or size limit."}},
			}
			return fs.SkipAll
		}
		return copyRegularFile(srcPath, dstPath, stageMaxBytes)
	})
	if stageProblem != nil {
		return "", plugins.Manifest{}, diagnosticWireError(stageProblem)
	}
	if walkErr != nil {
		return "", plugins.Manifest{}, diagnosticWireError(walkErr)
	}
	manifest, err := plugins.Validate(os.DirFS(stagingDir))
	if err != nil {
		return "", plugins.Manifest{}, diagnosticWireError(err)
	}
	keepStaging = true
	return stagingDir, manifest, nil
}

func copyRegularFile(srcPath, dstPath string, maxSize int64) error {
	src, err := os.Open(srcPath)
	if err != nil {
		return err
	}
	defer src.Close()
	if err := os.MkdirAll(filepath.Dir(dstPath), 0o700); err != nil {
		return err
	}
	dst, err := os.OpenFile(dstPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	n, copyErr := io.Copy(dst, io.LimitReader(src, maxSize+1))
	closeErr := dst.Close()
	if copyErr != nil {
		return copyErr
	}
	if closeErr != nil {
		return closeErr
	}
	if n > maxSize {
		return errors.New("file exceeds size limit")
	}
	return nil
}

type directorySwap struct {
	targetDir string
	backupDir string
	hadTarget bool
}

func beginDirectorySwap(stagingDir, targetDir, installedDir string) (*directorySwap, error) {
	backupDir := filepath.Join(installedDir, ".backup-"+filepath.Base(targetDir)+"."+filepath.Base(stagingDir))
	_ = removeDirForce(backupDir)
	hadTarget := false
	if _, err := os.Lstat(targetDir); err == nil {
		hadTarget = true
		if err := os.Rename(targetDir, backupDir); err != nil {
			return nil, err
		}
	}
	if err := os.Rename(stagingDir, targetDir); err != nil {
		if hadTarget {
			_ = os.Rename(backupDir, targetDir)
		}
		return nil, err
	}
	return &directorySwap{
		targetDir: targetDir,
		backupDir: backupDir,
		hadTarget: hadTarget,
	}, nil
}

func (s *directorySwap) commit() {
	if s != nil && s.hadTarget {
		_ = removeDirForce(s.backupDir)
	}
}

func (s *directorySwap) rollback() {
	if s == nil {
		return
	}
	_ = removeDirForce(s.targetDir)
	if s.hadTarget {
		_ = os.Rename(s.backupDir, s.targetDir)
	}
}

func swapDirectoryAtomic(stagingDir, targetDir, installedDir string) error {
	swap, err := beginDirectorySwap(stagingDir, targetDir, installedDir)
	if err != nil {
		return err
	}
	swap.commit()
	return nil
}

type directoryRemove struct {
	targetDir   string
	trashParent string
	backupDir   string
	hadTarget   bool
}

func beginDirectoryRemove(targetDir, parentDir, pluginID string) (*directoryRemove, error) {
	if _, err := os.Lstat(targetDir); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return &directoryRemove{targetDir: targetDir, hadTarget: false}, nil
		}
		return nil, err
	}
	trashParent, err := os.MkdirTemp(parentDir, ".uninstall-"+pluginID+".")
	if err != nil {
		return nil, err
	}
	backupDir := filepath.Join(trashParent, "plugin")
	if err := os.Rename(targetDir, backupDir); err != nil {
		_ = removeDirForce(trashParent)
		return nil, err
	}
	return &directoryRemove{
		targetDir:   targetDir,
		trashParent: trashParent,
		backupDir:   backupDir,
		hadTarget:   true,
	}, nil
}

func (r *directoryRemove) commit() error {
	if r == nil || !r.hadTarget || r.trashParent == "" {
		return nil
	}
	return removeDirForce(r.trashParent)
}

func (r *directoryRemove) rollback() error {
	if r == nil || !r.hadTarget {
		return nil
	}
	if err := os.Rename(r.backupDir, r.targetDir); err != nil {
		return err
	}
	if r.trashParent != "" {
		_ = removeDirForce(r.trashParent)
	}
	return nil
}
