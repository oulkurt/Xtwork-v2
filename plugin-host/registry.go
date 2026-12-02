package main

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"time"

	"github.com/oulkurt/Xtwork-v2/plugin-host/internal/plugins"
	"github.com/oulkurt/Xtwork-v2/plugin-host/internal/protocol"
)

const (
	stageMaxFiles     = 512
	stageMaxBytes     = 16 << 20
	stageIdentityFile = ".xtwork-stage-id"
)

type registryFile struct {
	Plugins              map[string]registryRecord `json:"plugins"`
	LastCommittedOp      string                    `json:"lastCommittedOp,omitempty"`
	CommittedOps         []string                  `json:"committedOps,omitempty"`
	SupersededPackageOps []string                  `json:"supersededPackageOps,omitempty"`
	CommittedCleanups    []string                  `json:"committedCleanups,omitempty"`
	PendingCleanups      []string                  `json:"pendingCleanups,omitempty"`
	PendingQuarantines   []string                  `json:"pendingQuarantines,omitempty"`
}

type lifecycleTx struct {
	OpID              string   `json:"opId"`
	Kind              string   `json:"kind"`
	PluginID          string   `json:"pluginId"`
	TargetDir         string   `json:"targetDir,omitempty"`
	StagingDir        string   `json:"stagingDir,omitempty"`
	StagedFingerprint string   `json:"stagedFingerprint,omitempty"`
	StagedIdentity    string   `json:"stagedIdentity,omitempty"`
	NoBackup          bool     `json:"noBackup,omitempty"`
	BackupDir         string   `json:"backupDir,omitempty"`
	BackupTrash       string   `json:"backupTrash,omitempty"`
	DataDir           string   `json:"dataDir,omitempty"`
	DataBackupDir     string   `json:"dataBackupDir,omitempty"`
	DataTrash         string   `json:"dataTrash,omitempty"`
	LegacyDir         string   `json:"legacyDir,omitempty"`
	LegacyTrash       string   `json:"legacyTrash,omitempty"`
	LegacyFiles       []string `json:"legacyFiles,omitempty"`
}

func (tx lifecycleTx) packageTrashPaths() []string {
	if tx.Kind == "reload" {
		if tx.BackupDir != "" {
			return []string{tx.BackupDir}
		}
		return nil
	}
	if tx.BackupTrash != "" {
		return []string{tx.BackupTrash}
	}
	return nil
}

func (tx lifecycleTx) hasDataBackup() bool {
	return tx.DataTrash != "" || tx.LegacyTrash != ""
}

func (tx lifecycleTx) trashPaths() []string {
	out := make([]string, 0, 3)
	if tx.Kind == "reload" {
		if tx.BackupDir != "" {
			out = append(out, tx.BackupDir)
		}
		return out
	}
	if tx.BackupTrash != "" {
		out = append(out, tx.BackupTrash)
	}
	if tx.DataTrash != "" {
		out = append(out, tx.DataTrash)
	}
	if tx.LegacyTrash != "" {
		out = append(out, tx.LegacyTrash)
	}
	return out
}

func newOpID() string {
	var buf [8]byte
	_, _ = rand.Read(buf[:])
	return fmt.Sprintf("%d-%s", time.Now().UnixNano(), hex.EncodeToString(buf[:]))
}

func lifecycleTxPath(dataDir, opID string) string {
	return filepath.Join(dataDir, ".lifecycle-tx-"+opID+".json")
}

func syncDir(dir string) error {
	if dir == "" || runtime.GOOS == "windows" {
		return nil
	}
	f, err := os.Open(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	syncErr := f.Sync()
	closeErr := f.Close()
	if syncErr != nil {
		return syncErr
	}
	return closeErr
}

func syncDirTree(root string) error {
	if root == "" || runtime.GOOS == "windows" {
		return nil
	}
	var dirs []string
	if err := filepath.WalkDir(root, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			dirs = append(dirs, path)
		}
		return nil
	}); err != nil {
		return err
	}
	for i := len(dirs) - 1; i >= 0; i-- {
		if err := syncDir(dirs[i]); err != nil {
			return err
		}
	}
	return nil
}

func ensureDirDurable(dir string) error {
	clean := filepath.Clean(dir)
	if clean == "" || clean == "." {
		return nil
	}
	var missing []string
	cur := clean
	for {
		linfo, lerr := os.Lstat(cur)
		if lerr == nil {
			if linfo.IsDir() && linfo.Mode()&fs.ModeSymlink == 0 {
				break
			}
			sinfo, serr := os.Stat(cur)
			if serr != nil {
				return serr
			}
			if !sinfo.IsDir() {
				return errors.New("not a directory")
			}
			break
		}
		if !errors.Is(lerr, os.ErrNotExist) {
			return lerr
		}
		missing = append(missing, cur)
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		cur = parent
	}
	if len(missing) == 0 {
		return nil
	}
	if err := os.MkdirAll(clean, 0o700); err != nil {
		for j := 0; j < len(missing); j++ {
			_ = os.Remove(missing[j])
		}
		return err
	}
	for i := 0; i < len(missing); i++ {
		if err := syncDir(missing[i]); err != nil {
			for j := 0; j < len(missing); j++ {
				_ = os.Remove(missing[j])
			}
			return err
		}
	}
	if err := syncDir(filepath.Dir(missing[len(missing)-1])); err != nil {
		for j := 0; j < len(missing); j++ {
			_ = os.Remove(missing[j])
		}
		return err
	}
	return nil
}

func replaceFileDurable(src, dst string) error {
	if platformReplaceFileDurable != nil {
		return platformReplaceFileDurable(src, dst)
	}
	return os.Rename(src, dst)
}

func syncFileDurable(path string) error {
	if platformSyncFileDurable != nil {
		return platformSyncFileDurable(path)
	}
	return nil
}

func writeLifecycleTx(dataDir string, tx lifecycleTx) error {
	if err := ensureDirDurable(dataDir); err != nil {
		return err
	}
	file, err := os.CreateTemp(dataDir, ".lifecycle-tmp-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	enc := json.NewEncoder(file)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(tx); err != nil {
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
	txPath := lifecycleTxPath(dataDir, tx.OpID)
	if err := replaceFileDurable(file.Name(), txPath); err != nil {
		return err
	}
	if err := syncFileDurable(txPath); err != nil {
		return err
	}
	return syncDir(dataDir)
}

func removeLifecycleTx(dataDir, opID string) error {
	if opID == "" {
		return nil
	}
	err := os.Remove(lifecycleTxPath(dataDir, opID))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return syncDir(dataDir)
}

func hashDir(root string) (string, error) {
	info, err := os.Lstat(root)
	if err != nil {
		return "", err
	}
	if !info.IsDir() {
		return "", errors.New("not a directory")
	}
	h := sha256.New()
	walkErr := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		if rel == "." {
			return nil
		}
		relSlash := filepath.ToSlash(rel)
		if relSlash == stageIdentityFile && !d.IsDir() && d.Type()&fs.ModeSymlink == 0 {
			return nil
		}
		if d.Type()&fs.ModeSymlink != 0 {
			target, err := os.Readlink(path)
			if err != nil {
				return err
			}
			fmt.Fprintf(h, "L:%d:%s->%d:%s\n", len(relSlash), relSlash, len(target), target)
			return nil
		}
		if d.IsDir() {
			fmt.Fprintf(h, "D:%d:%s\n", len(relSlash), relSlash)
			return nil
		}
		fi, err := d.Info()
		if err != nil {
			return err
		}
		if !fi.Mode().IsRegular() {
			fmt.Fprintf(h, "O:%d:%s:%o\n", len(relSlash), relSlash, fi.Mode())
			return nil
		}
		f, err := os.Open(path)
		if err != nil {
			return err
		}
		fmt.Fprintf(h, "F:%d:%s:%d:", len(relSlash), relSlash, fi.Size())
		_, copyErr := io.Copy(h, f)
		closeErr := f.Close()
		if copyErr != nil {
			return copyErr
		}
		if closeErr != nil {
			return closeErr
		}
		_, _ = h.Write([]byte("\n"))
		return nil
	})
	if walkErr != nil {
		return "", walkErr
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func findPendingPluginTxs(dataDir, pluginID, excludeOpID string) ([]lifecycleTx, error) {
	entries, err := os.ReadDir(dataDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	var result []lifecycleTx
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasPrefix(name, ".lifecycle-tx-") || !strings.HasSuffix(name, ".json") {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(dataDir, name))
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return nil, err
		}
		var tx lifecycleTx
		if err := json.Unmarshal(raw, &tx); err != nil {
			return nil, err
		}
		if tx.OpID == "" || tx.Kind == "" || tx.PluginID == "" {
			return nil, errors.New("corrupt lifecycle transaction log")
		}
		if tx.PluginID == pluginID && tx.OpID != excludeOpID {
			result = append(result, tx)
		}
	}
	return result, nil
}

func hasUntrackedLegacyBackupForPlugin(installedDir, dataDir, pluginID string, tracked map[string]bool) (bool, error) {
	checkDir := func(dir string, prefixes []string) (bool, error) {
		entries, err := os.ReadDir(dir)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return false, nil
			}
			return false, err
		}
		for _, entry := range entries {
			name := entry.Name()
			fullPath := filepath.Clean(filepath.Join(dir, name))
			if tracked[fullPath] {
				continue
			}
			for _, prefix := range prefixes {
				if !strings.HasPrefix(name, prefix) || extractTaggedPluginID(name, prefix) != pluginID {
					continue
				}
				if prefix == ".uninstall-" {
					if _, bakErr := os.Lstat(filepath.Join(fullPath, "plugin")); errors.Is(bakErr, os.ErrNotExist) {
						continue
					}
				}
				return true, nil
			}
		}
		return false, nil
	}
	if found, err := checkDir(installedDir, []string{".backup-", ".uninstall-"}); err != nil || found {
		return found, err
	}
	return checkDir(dataDir, []string{".uninstall-"})
}

func extractTaggedPluginID(entryName, prefix string) string {
	rest := strings.TrimPrefix(entryName, prefix)
	if idx := strings.IndexByte(rest, '.'); idx > 0 {
		return rest[:idx]
	}
	return ""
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

func saveRegistryWithSync(dataDir string, reg registryFile) (bool, error) {
	if err := ensureDirDurable(dataDir); err != nil {
		return false, err
	}
	file, err := os.CreateTemp(dataDir, ".registry-*")
	if err != nil {
		return false, err
	}
	defer os.Remove(file.Name())
	enc := json.NewEncoder(file)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(reg); err != nil {
		_ = file.Close()
		return false, err
	}
	if err := file.Sync(); err != nil {
		_ = file.Close()
		return false, err
	}
	if err := file.Close(); err != nil {
		return false, err
	}
	regPath := filepath.Join(dataDir, "registry.json")
	if err := replaceFileDurable(file.Name(), regPath); err != nil {
		return false, err
	}
	if err := syncFileDurable(regPath); err != nil {
		return true, err
	}
	return true, syncDir(dataDir)
}

func saveRegistry(dataDir string, reg registryFile) error {
	_, err := saveRegistryWithSync(dataDir, reg)
	return err
}

var (
	platformKernelDirIdentity  func(path string, info os.FileInfo) (string, bool, error)
	platformMatchKernelDirID   func(path string, info os.FileInfo, expected string) (bool, error)
	platformVolumeFSName       func(path string) string
	platformReplaceFileDurable func(src, dst string) error
	platformSyncFileDurable    func(path string) error
	beforeStageIdentityHook    func(stagingDir string)
	beforeVerifiedMoveHook     func(targetDir string)
	errStageMarkerMismatch     = errors.New("stage marker missing or mismatched on matching kernel directory")
	errStageSizeExceeded       = errors.New("file exceeds size limit")
)

func writeStageIdentity(dir string) (string, error) {
	var buf [16]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", err
	}
	token := hex.EncodeToString(buf[:])
	dst, err := os.OpenFile(filepath.Join(dir, stageIdentityFile), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return "", err
	}
	_, writeErr := dst.WriteString(token)
	var syncErr error
	if writeErr == nil {
		syncErr = dst.Sync()
	}
	closeErr := dst.Close()
	if writeErr != nil {
		return "", writeErr
	}
	if syncErr != nil {
		return "", syncErr
	}
	if closeErr != nil {
		return "", closeErr
	}
	return "tok:" + token, nil
}

func isPlainTokenIdentity(expectedIdentity string) bool {
	return strings.HasPrefix(expectedIdentity, "tok:") && !strings.Contains(expectedIdentity, "@")
}

func clearStageIdentity(dir, expectedIdentity string) {
	if dir == "" || !strings.HasPrefix(expectedIdentity, "tok:") || !strings.Contains(expectedIdentity, "@") {
		return
	}
	if sameStagedIdentity(dir, expectedIdentity) {
		_ = os.Remove(filepath.Join(dir, stageIdentityFile))
	}
}

func readStageIdentityErr(dir string) (string, bool, error) {
	p := filepath.Join(dir, stageIdentityFile)
	info, err := os.Lstat(p)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", false, nil
		}
		return "", false, err
	}
	if !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > 128 {
		return "", false, nil
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", false, nil
		}
		return "", false, err
	}
	tok := strings.TrimSpace(string(raw))
	if tok == "" {
		return "", false, nil
	}
	return "tok:" + tok, true, nil
}

func readStageIdentity(dir string) (string, bool) {
	tok, ok, err := readStageIdentityErr(dir)
	if err != nil {
		return "", false
	}
	return tok, ok
}

func stagingStillPresent(tx lifecycleTx) (bool, error) {
	if tx.StagingDir == "" {
		return false, nil
	}
	_, err := os.Lstat(tx.StagingDir)
	if err == nil {
		return true, nil
	}
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return false, err
}

func statDirIdentity(info os.FileInfo) string {
	return fmt.Sprintf("stat:%o:%d", info.Mode().Perm(), info.ModTime().UnixNano())
}

func winCreationDirIdentity(info os.FileInfo) (string, bool) {
	sys := info.Sys()
	if sys == nil {
		return "", false
	}
	v := reflect.ValueOf(sys)
	if v.Kind() == reflect.Ptr && !v.IsNil() {
		v = v.Elem()
	}
	if v.Kind() != reflect.Struct {
		return "", false
	}
	ct := v.FieldByName("CreationTime")
	if !ct.IsValid() || ct.Kind() != reflect.Struct {
		return "", false
	}
	hi := ct.FieldByName("HighDateTime")
	lo := ct.FieldByName("LowDateTime")
	if !hi.IsValid() || !lo.IsValid() || !hi.CanUint() || !lo.CanUint() {
		return "", false
	}
	if hi.Uint() == 0 && lo.Uint() == 0 {
		return "", false
	}
	return fmt.Sprintf("win:%v:%v:%o", hi.Interface(), lo.Interface(), info.Mode().Perm()), true
}

func unixDirIdentity(info os.FileInfo) (string, bool) {
	sys := info.Sys()
	if sys == nil {
		return "", false
	}
	v := reflect.ValueOf(sys)
	if v.Kind() == reflect.Ptr && !v.IsNil() {
		v = v.Elem()
	}
	if v.Kind() != reflect.Struct {
		return "", false
	}
	dev := v.FieldByName("Dev")
	ino := v.FieldByName("Ino")
	if !dev.IsValid() || !ino.IsValid() {
		return "", false
	}
	return fmt.Sprintf("unixid:%v:%v", dev.Interface(), ino.Interface()), true
}

func kernelDirIdentityErr(path string, info os.FileInfo) (string, bool, error) {
	if id, ok := unixDirIdentity(info); ok {
		return id, true, nil
	}
	if platformKernelDirIdentity != nil {
		return platformKernelDirIdentity(path, info)
	}
	return "", false, nil
}

func sameKernelIdentityErr(path string, info os.FileInfo, expected string) (bool, error) {
	if strings.HasPrefix(expected, "unixid:") || strings.HasPrefix(expected, "unix:") {
		id, ok := unixDirIdentity(info)
		if !ok {
			return false, nil
		}
		if strings.HasPrefix(expected, "unixid:") {
			return expected == id, nil
		}
		legacyPrefix := "unix:" + strings.TrimPrefix(id, "unixid:")
		return expected == legacyPrefix || strings.HasPrefix(expected, legacyPrefix+":"), nil
	}
	if strings.HasPrefix(expected, "winid128:") || strings.HasPrefix(expected, "winid64:") || strings.HasPrefix(expected, "winid:") {
		if platformMatchKernelDirID == nil {
			return false, nil
		}
		return platformMatchKernelDirID(path, info, expected)
	}
	return false, nil
}

func dirIdentity(path string) (string, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return "", err
	}
	if !info.IsDir() || info.Mode()&fs.ModeSymlink != 0 {
		return "", errors.New("not a directory")
	}
	if tok, ok := readStageIdentity(path); ok {
		kid, kok, kerr := kernelDirIdentityErr(path, info)
		if kerr != nil {
			return "", kerr
		}
		if kok {
			return tok + "@" + kid, nil
		}
		return tok, nil
	}
	kid, kok, kerr := kernelDirIdentityErr(path, info)
	if kerr != nil {
		return "", kerr
	}
	if kok {
		return kid, nil
	}
	return "", nil
}

func sameStagedIdentityErr(path, expectedIdentity string) (bool, error) {
	if path == "" || expectedIdentity == "" {
		return false, nil
	}
	info, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	if !info.IsDir() || info.Mode()&fs.ModeSymlink != 0 {
		return false, nil
	}
	if strings.HasPrefix(expectedIdentity, "tok:") {
		tokPart, kernelPart, hasKernel := strings.Cut(expectedIdentity, "@")
		if hasKernel {
			kMatch, kErr := sameKernelIdentityErr(path, info, kernelPart)
			if kErr != nil {
				return false, kErr
			}
			if !kMatch {
				return false, nil
			}
			tok, ok, readErr := readStageIdentityErr(path)
			if readErr != nil {
				return false, readErr
			}
			if !ok || tok != tokPart {
				return false, errStageMarkerMismatch
			}
			return true, nil
		}
		tok, ok, readErr := readStageIdentityErr(path)
		if readErr != nil {
			return false, readErr
		}
		return ok && tok == tokPart, nil
	}
	if strings.HasPrefix(expectedIdentity, "unixid:") || strings.HasPrefix(expectedIdentity, "unix:") || strings.HasPrefix(expectedIdentity, "winid128:") || strings.HasPrefix(expectedIdentity, "winid64:") || strings.HasPrefix(expectedIdentity, "winid:") {
		return sameKernelIdentityErr(path, info, expectedIdentity)
	}
	if strings.HasPrefix(expectedIdentity, "stat:") {
		return statDirIdentity(info) == expectedIdentity, nil
	}
	if strings.HasPrefix(expectedIdentity, "win:") {
		id, ok := winCreationDirIdentity(info)
		return ok && id == expectedIdentity, nil
	}
	return false, nil
}

func sameStagedIdentity(path, expectedIdentity string) bool {
	matched, err := sameStagedIdentityErr(path, expectedIdentity)
	return err == nil && matched
}

func matchesStagedDirErr(path, expectedFingerprint, expectedIdentity string) (bool, bool, error) {
	idMatched := false
	if expectedIdentity != "" {
		matched, err := sameStagedIdentityErr(path, expectedIdentity)
		if err != nil {
			return false, false, err
		}
		if !matched {
			return false, false, nil
		}
		idMatched = true
	}
	if expectedFingerprint == "" {
		return false, idMatched, nil
	}
	fp, err := hashDir(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, idMatched, nil
		}
		return false, idMatched, err
	}
	return fp == expectedFingerprint, idMatched, nil
}

func matchesStagedDir(path, expectedFingerprint, expectedIdentity string) bool {
	matched, _, err := matchesStagedDirErr(path, expectedFingerprint, expectedIdentity)
	return err == nil && matched
}

func restoreUncommittedReload(tx lifecycleTx) (bool, bool) {
	handleMissingBackup := func() (bool, bool) {
		if present, stErr := stagingStillPresent(tx); stErr != nil {
			return false, false
		} else if present {
			return true, false
		}
		if tx.TargetDir != "" && (tx.StagedIdentity != "" || tx.NoBackup) {
			if isPlainTokenIdentity(tx.StagedIdentity) {
				idMatch, idErr := sameStagedIdentityErr(tx.TargetDir, tx.StagedIdentity)
				if idErr != nil || idMatch {
					return false, true
				}
				return true, false
			}
			fullMatch, idMatch, idErr := matchesStagedDirErr(tx.TargetDir, tx.StagedFingerprint, tx.StagedIdentity)
			if idErr != nil {
				return false, true
			}
			if fullMatch {
				if removeVerifiedPluginDirAtomic(filepath.Dir(tx.TargetDir), tx.TargetDir, tx.OpID, tx.StagedFingerprint, tx.StagedIdentity, false) == nil {
					return true, false
				}
				return false, true
			}
			if idMatch {
				return false, true
			}
		}
		return true, false
	}
	if tx.BackupDir == "" {
		return handleMissingBackup()
	}
	_, bakErr := os.Lstat(tx.BackupDir)
	if errors.Is(bakErr, os.ErrNotExist) {
		return handleMissingBackup()
	}
	if bakErr != nil {
		return false, false
	}
	_, targetErr := os.Lstat(tx.TargetDir)
	if errors.Is(targetErr, os.ErrNotExist) {
		return os.Rename(tx.BackupDir, tx.TargetDir) == nil, false
	}
	if targetErr != nil {
		return false, false
	}
	if present, stErr := stagingStillPresent(tx); stErr != nil || present {
		return false, false
	}
	if isPlainTokenIdentity(tx.StagedIdentity) {
		return false, false
	}
	if fullMatch, _, idErr := matchesStagedDirErr(tx.TargetDir, tx.StagedFingerprint, tx.StagedIdentity); idErr != nil || !fullMatch {
		return false, false
	}
	if beforeVerifiedMoveHook != nil {
		beforeVerifiedMoveHook(tx.TargetDir)
	}
	verifyTarget := filepath.Join(filepath.Dir(tx.TargetDir), ".verify-uncommitted-"+newOpID())
	if err := os.Rename(tx.TargetDir, verifyTarget); err != nil {
		return false, false
	}
	if postMatch, _, postErr := matchesStagedDirErr(verifyTarget, tx.StagedFingerprint, tx.StagedIdentity); postErr != nil || !postMatch {
		restoreUnmatchedMovedDir(verifyTarget, tx.TargetDir)
		return false, false
	}
	stagedTarget := filepath.Join(filepath.Dir(tx.TargetDir), ".staging-uncommitted-"+newOpID())
	if err := os.Rename(verifyTarget, stagedTarget); err != nil {
		restoreUnmatchedMovedDir(verifyTarget, tx.TargetDir)
		return false, false
	}
	if err := os.Rename(tx.BackupDir, tx.TargetDir); err != nil {
		restoreUnmatchedMovedDir(stagedTarget, tx.TargetDir)
		return false, false
	}
	_ = removeDirForce(stagedTarget)
	return true, false
}

func quarantineLegacyEntry(parentDir, name string) bool {
	src := filepath.Join(parentDir, name)
	quarantineDir := filepath.Join(parentDir, ".quarantine")
	if _, err := os.Lstat(src); errors.Is(err, os.ErrNotExist) {
		return syncDir(quarantineDir) == nil && syncDir(parentDir) == nil
	}
	if err := os.MkdirAll(quarantineDir, 0o700); err != nil {
		return false
	}
	dst := filepath.Join(quarantineDir, name)
	if _, err := os.Lstat(dst); err == nil {
		dst = filepath.Join(quarantineDir, name+"-"+newOpID())
	}
	if os.Rename(src, dst) != nil {
		return false
	}
	if syncDir(quarantineDir) != nil || syncDir(parentDir) != nil {
		return false
	}
	return true
}

type legacyBackupEntry struct {
	name      string
	fullPath  string
	backupDir string
	kind      string
}

func reconcileUntrackedLegacyBackups(dataDir, installedDir string, reg *registryFile, trackedPaths, pendingRecoveryIDs map[string]bool) bool {
	installedEntries, installedErr := os.ReadDir(installedDir)
	if installedErr != nil && !errors.Is(installedErr, os.ErrNotExist) {
		for id := range reg.Plugins {
			pendingRecoveryIDs[id] = true
		}
		return false
	}
	dataEntries, dataErr := os.ReadDir(dataDir)
	if dataErr != nil && !errors.Is(dataErr, os.ErrNotExist) {
		for id := range reg.Plugins {
			pendingRecoveryIDs[id] = true
		}
		return false
	}

	pkgByID := make(map[string][]legacyBackupEntry)
	dataByID := make(map[string][]legacyBackupEntry)
	allIDs := make(map[string]bool)
	dirty := false

	for _, entry := range installedEntries {
		name := entry.Name()
		fullPath := filepath.Clean(filepath.Join(installedDir, name))
		if trackedPaths[fullPath] {
			continue
		}
		switch {
		case strings.HasPrefix(name, ".backup-"):
			pluginID := extractTaggedPluginID(name, ".backup-")
			if pluginID == "" {
				continue
			}
			pkgByID[pluginID] = append(pkgByID[pluginID], legacyBackupEntry{
				name:     name,
				fullPath: fullPath,
				kind:     "backup",
			})
			allIDs[pluginID] = true
		case strings.HasPrefix(name, ".uninstall-"):
			pluginID := extractTaggedPluginID(name, ".uninstall-")
			if pluginID == "" {
				continue
			}
			backupDir := filepath.Join(fullPath, "plugin")
			if _, bakErr := os.Lstat(backupDir); errors.Is(bakErr, os.ErrNotExist) {
				quarantineLegacyEntry(installedDir, name)
				continue
			} else if bakErr != nil {
				if _, existsInReg := reg.Plugins[pluginID]; existsInReg {
					pendingRecoveryIDs[pluginID] = true
				}
				continue
			}
			pkgByID[pluginID] = append(pkgByID[pluginID], legacyBackupEntry{
				name:      name,
				fullPath:  fullPath,
				backupDir: backupDir,
				kind:      "uninstall",
			})
			allIDs[pluginID] = true
		}
	}

	for _, entry := range dataEntries {
		name := entry.Name()
		fullPath := filepath.Clean(filepath.Join(dataDir, name))
		if trackedPaths[fullPath] {
			continue
		}
		switch {
		case strings.HasPrefix(name, ".backup-"):
			if extractTaggedPluginID(name, ".backup-") != "" {
				quarantineLegacyEntry(dataDir, name)
			}
		case strings.HasPrefix(name, ".uninstall-"):
			pluginID := extractTaggedPluginID(name, ".uninstall-")
			if pluginID == "" {
				continue
			}
			backupDir := filepath.Join(fullPath, "plugin")
			if _, bakErr := os.Lstat(backupDir); errors.Is(bakErr, os.ErrNotExist) {
				quarantineLegacyEntry(dataDir, name)
				continue
			} else if bakErr != nil {
				if _, existsInReg := reg.Plugins[pluginID]; existsInReg {
					pendingRecoveryIDs[pluginID] = true
				}
				continue
			}
			dataByID[pluginID] = append(dataByID[pluginID], legacyBackupEntry{
				name:      name,
				fullPath:  fullPath,
				backupDir: backupDir,
				kind:      "uninstall",
			})
			allIDs[pluginID] = true
		}
	}

	quarantineBatch := func(items ...[]legacyBackupEntry) bool {
		var paths []string
		for _, group := range items {
			for _, item := range group {
				paths = append(paths, item.fullPath)
			}
		}
		if len(paths) == 0 {
			return true
		}
		if len(paths) == 1 {
			return quarantineLegacyEntry(filepath.Dir(paths[0]), filepath.Base(paths[0]))
		}
		prevQuarantines := slices.Clone(reg.PendingQuarantines)
		added := false
		for _, p := range paths {
			if !slices.Contains(reg.PendingQuarantines, p) {
				reg.PendingQuarantines = append(reg.PendingQuarantines, p)
				added = true
			}
		}
		if added {
			renamed, syncErr := saveRegistryWithSync(dataDir, *reg)
			if syncErr != nil {
				if !renamed {
					reg.PendingQuarantines = prevQuarantines
				}
				return false
			}
		}
		allMoved := true
		for _, p := range paths {
			if quarantineLegacyEntry(filepath.Dir(p), filepath.Base(p)) {
				if idx := slices.Index(reg.PendingQuarantines, p); idx >= 0 {
					reg.PendingQuarantines = slices.Delete(reg.PendingQuarantines, idx, idx+1)
					dirty = true
				}
			} else {
				allMoved = false
			}
		}
		return allMoved
	}

	for pluginID := range allIDs {
		pkgs := pkgByID[pluginID]
		datas := dataByID[pluginID]
		if _, existsInReg := reg.Plugins[pluginID]; !existsInReg {
			quarantineBatch(pkgs, datas)
			continue
		}
		if pendingRecoveryIDs[pluginID] {
			continue
		}
		targetDir := filepath.Join(installedDir, pluginID)
		_, statErr := os.Lstat(targetDir)
		if statErr == nil {
			quarantineBatch(pkgs, datas)
			continue
		}
		if !errors.Is(statErr, os.ErrNotExist) {
			pendingRecoveryIDs[pluginID] = true
			continue
		}
		if len(pkgs) != 1 {
			if !quarantineBatch(pkgs, datas) {
				pendingRecoveryIDs[pluginID] = true
			}
			continue
		}
		pb := pkgs[0]
		if pb.kind == "backup" {
			quarantineBatch(datas)
			if os.Rename(pb.fullPath, targetDir) != nil {
				pendingRecoveryIDs[pluginID] = true
			} else {
				syncDir(installedDir)
			}
			continue
		}
		if len(datas) == 0 {
			if os.Rename(pb.backupDir, targetDir) == nil {
				syncDir(installedDir)
				_ = removeDirForce(pb.fullPath)
			} else {
				pendingRecoveryIDs[pluginID] = true
			}
			continue
		}
		if len(datas) > 1 {
			if !quarantineBatch(datas) {
				pendingRecoveryIDs[pluginID] = true
				continue
			}
			if os.Rename(pb.backupDir, targetDir) == nil {
				syncDir(installedDir)
				_ = removeDirForce(pb.fullPath)
			} else {
				pendingRecoveryIDs[pluginID] = true
			}
			continue
		}
		db := datas[0]
		pluginDataDir := filepath.Join(dataDir, pluginID)
		_, dataStatErr := os.Lstat(pluginDataDir)
		if dataStatErr == nil {
			quarantineLegacyEntry(dataDir, db.name)
			if os.Rename(pb.backupDir, targetDir) == nil {
				syncDir(installedDir)
				_ = removeDirForce(pb.fullPath)
			} else {
				pendingRecoveryIDs[pluginID] = true
			}
			continue
		}
		if !errors.Is(dataStatErr, os.ErrNotExist) {
			pendingRecoveryIDs[pluginID] = true
			continue
		}
		tx := lifecycleTx{
			OpID:          newOpID(),
			Kind:          "uninstall",
			PluginID:      pluginID,
			TargetDir:     targetDir,
			BackupDir:     pb.backupDir,
			BackupTrash:   pb.fullPath,
			DataDir:       pluginDataDir,
			DataBackupDir: db.backupDir,
			DataTrash:     db.fullPath,
		}
		if writeLifecycleTx(dataDir, tx) != nil {
			pendingRecoveryIDs[pluginID] = true
			continue
		}
		dataOK := restoreUninstallDirMove(tx.DataDir, tx.DataBackupDir, tx.DataTrash)
		if !dataOK {
			pendingRecoveryIDs[pluginID] = true
			continue
		}
		pkgOK := restoreUninstallDirMove(tx.TargetDir, tx.BackupDir, tx.BackupTrash)
		if pkgOK && syncDir(dataDir) == nil && syncDir(installedDir) == nil {
			_ = removeLifecycleTx(dataDir, tx.OpID)
		} else {
			pendingRecoveryIDs[pluginID] = true
		}
	}
	return dirty
}

func restoreUninstallDirMoveEx(targetDir, backupDir, trashParent string) (bool, bool) {
	if trashParent == "" {
		return true, false
	}
	moved := false
	if backupDir != "" {
		_, bakErr := os.Lstat(backupDir)
		if bakErr == nil {
			_, targetErr := os.Lstat(targetDir)
			if !errors.Is(targetErr, os.ErrNotExist) {
				return false, false
			}
			if os.Rename(backupDir, targetDir) != nil {
				return false, false
			}
			moved = true
		} else if !errors.Is(bakErr, os.ErrNotExist) {
			return false, false
		}
	}
	_ = removeDirForce(trashParent)
	return true, moved
}

func restoreUninstallDirMove(targetDir, backupDir, trashParent string) bool {
	ok, _ := restoreUninstallDirMoveEx(targetDir, backupDir, trashParent)
	return ok
}

func restoreUninstallLegacyMoveEx(legacyDir, legacyTrash string, files []string) (bool, bool) {
	if legacyTrash == "" {
		return true, false
	}
	allOK := true
	moved := false
	for _, name := range files {
		src := filepath.Join(legacyTrash, name)
		dst := filepath.Join(legacyDir, name)
		_, srcErr := os.Lstat(src)
		if errors.Is(srcErr, os.ErrNotExist) {
			continue
		}
		if srcErr != nil {
			allOK = false
			continue
		}
		_, dstErr := os.Lstat(dst)
		if !errors.Is(dstErr, os.ErrNotExist) {
			allOK = false
			continue
		}
		if os.Rename(src, dst) != nil {
			allOK = false
			continue
		}
		moved = true
	}
	if allOK {
		_ = removeDirForce(legacyTrash)
	}
	return allOK, moved
}

func restoreUninstallLegacyMove(legacyDir, legacyTrash string, files []string) bool {
	ok, _ := restoreUninstallLegacyMoveEx(legacyDir, legacyTrash, files)
	return ok
}

func restoreRetainedDataBackup(tx lifecycleTx) (bool, bool) {
	dataOK, dataMoved := restoreUninstallDirMoveEx(tx.DataDir, tx.DataBackupDir, tx.DataTrash)
	legacyOK, legacyMoved := restoreUninstallLegacyMoveEx(tx.LegacyDir, tx.LegacyTrash, tx.LegacyFiles)
	return dataOK && legacyOK, dataMoved || legacyMoved
}

type loadedLifecycleWal struct {
	path string
	tx   lifecycleTx
}

func reconcileLifecycleAndCleanups(dataDir, installedDir string, reg *registryFile) (map[string]bool, map[string]bool, bool) {
	skipLocalIDs := make(map[string]bool)
	pendingRecoveryIDs := make(map[string]bool)
	trackedPaths := make(map[string]bool)
	regDirty := false

	promoteCommittedTrash := func(paths []string) bool {
		changed := false
		for _, tp := range paths {
			if tp == "" {
				continue
			}
			if !slices.Contains(reg.CommittedCleanups, tp) {
				reg.CommittedCleanups = append(reg.CommittedCleanups, tp)
				regDirty = true
				changed = true
			}
			if idx := slices.Index(reg.PendingCleanups, tp); idx >= 0 {
				reg.PendingCleanups = slices.Delete(reg.PendingCleanups, idx, idx+1)
				regDirty = true
				changed = true
			}
		}
		return changed
	}

	var uncommitted []loadedLifecycleWal
	dataEntries, dataReadErr := os.ReadDir(dataDir)
	walScanFailed := dataReadErr != nil && !errors.Is(dataReadErr, os.ErrNotExist)
	if walScanFailed {
		for id := range reg.Plugins {
			pendingRecoveryIDs[id] = true
		}
	}
	if dataReadErr == nil {
		for _, entry := range dataEntries {
			name := entry.Name()
			if entry.IsDir() || !strings.HasPrefix(name, ".lifecycle-tx-") || !strings.HasSuffix(name, ".json") {
				continue
			}
			txPath := filepath.Join(dataDir, name)
			raw, err := os.ReadFile(txPath)
			if err != nil {
				if !errors.Is(err, os.ErrNotExist) {
					walScanFailed = true
					for id := range reg.Plugins {
						pendingRecoveryIDs[id] = true
					}
				}
				continue
			}
			var tx lifecycleTx
			if json.Unmarshal(raw, &tx) != nil || tx.OpID == "" || tx.Kind == "" || tx.PluginID == "" {
				walScanFailed = true
				for id := range reg.Plugins {
					pendingRecoveryIDs[id] = true
				}
				continue
			}
			trash := tx.trashPaths()
			pkgSuperseded := slices.Contains(reg.SupersededPackageOps, tx.OpID)
			committed := reg.LastCommittedOp == tx.OpID || slices.Contains(reg.CommittedOps, tx.OpID)
			if !committed && !pkgSuperseded {
				for _, tp := range trash {
					if slices.Contains(reg.CommittedCleanups, tp) || slices.Contains(reg.PendingCleanups, tp) {
						committed = true
						break
					}
				}
			}
			if committed {
				prevCommitted := slices.Clone(reg.CommittedCleanups)
				prevPending := slices.Clone(reg.PendingCleanups)
				if promoteCommittedTrash(trash) {
					renamed, syncErr := saveRegistryWithSync(dataDir, *reg)
					if syncErr != nil {
						if !renamed {
							reg.CommittedCleanups = prevCommitted
							reg.PendingCleanups = prevPending
						}
						for _, tp := range trash {
							trackedPaths[filepath.Clean(tp)] = true
						}
						continue
					}
					regDirty = false
				}
				if syncDir(dataDir) != nil || syncDir(installedDir) != nil {
					if !slices.Contains(reg.CommittedOps, tx.OpID) {
						reg.CommittedOps = append(reg.CommittedOps, tx.OpID)
						regDirty = true
					}
					for _, tp := range trash {
						trackedPaths[filepath.Clean(tp)] = true
					}
					continue
				}
				if removeLifecycleTx(dataDir, tx.OpID) == nil {
					if tx.Kind == "install" || tx.Kind == "reload" {
						clearStageIdentity(tx.TargetDir, tx.StagedIdentity)
					}
					if reg.LastCommittedOp == tx.OpID {
						reg.LastCommittedOp = ""
						regDirty = true
					}
					if idx := slices.Index(reg.CommittedOps, tx.OpID); idx >= 0 {
						reg.CommittedOps = slices.Delete(reg.CommittedOps, idx, idx+1)
						regDirty = true
					}
					if idx := slices.Index(reg.SupersededPackageOps, tx.OpID); idx >= 0 {
						reg.SupersededPackageOps = slices.Delete(reg.SupersededPackageOps, idx, idx+1)
						regDirty = true
					}
				} else {
					if !slices.Contains(reg.CommittedOps, tx.OpID) {
						reg.CommittedOps = append(reg.CommittedOps, tx.OpID)
						regDirty = true
					}
					for _, tp := range trash {
						trackedPaths[filepath.Clean(tp)] = true
					}
				}
				continue
			}
			uncommitted = append(uncommitted, loadedLifecycleWal{path: txPath, tx: tx})
		}
	}

	syncTxDirs := func(tx lifecycleTx) bool {
		switch tx.Kind {
		case "install", "reload":
			if tx.TargetDir != "" && syncDir(filepath.Dir(tx.TargetDir)) != nil {
				return false
			}
			return true
		case "uninstall":
			return syncDir(dataDir) == nil && syncDir(installedDir) == nil
		default:
			return true
		}
	}

	completedOps := make(map[string]bool)
	pending := uncommitted
	for len(pending) > 0 {
		madeProgress := false
		nextPending := make([]loadedLifecycleWal, 0, len(pending))
		uninstallRound := make([]loadedLifecycleWal, 0, len(pending))

		for _, w := range pending {
			tx := w.tx
			if completedOps[tx.OpID] {
				if syncTxDirs(tx) {
					if removeLifecycleTx(dataDir, tx.OpID) == nil {
						madeProgress = true
						if idx := slices.Index(reg.SupersededPackageOps, tx.OpID); idx >= 0 {
							reg.SupersededPackageOps = slices.Delete(reg.SupersededPackageOps, idx, idx+1)
							regDirty = true
						}
						continue
					}
				}
				nextPending = append(nextPending, w)
				continue
			}
			switch tx.Kind {
			case "uninstall":
				uninstallRound = append(uninstallRound, w)
			case "install":
				done := false
				if present, stErr := stagingStillPresent(tx); stErr != nil {
					done = false
				} else if present {
					done = true
				} else if tx.TargetDir == "" {
					done = true
				} else if _, statErr := os.Lstat(tx.TargetDir); errors.Is(statErr, os.ErrNotExist) {
					done = true
				} else if statErr == nil {
					if tx.StagedFingerprint != "" {
						if !isPlainTokenIdentity(tx.StagedIdentity) {
							if fullMatch, _, idErr := matchesStagedDirErr(tx.TargetDir, tx.StagedFingerprint, tx.StagedIdentity); idErr == nil && fullMatch {
								done = removeVerifiedPluginDirAtomic(installedDir, tx.TargetDir, tx.OpID, tx.StagedFingerprint, tx.StagedIdentity, false) == nil
							}
						}
					} else if tx.StagedIdentity == "" {
						if _, existsInReg := reg.Plugins[tx.PluginID]; !existsInReg {
							done = removePluginDirAtomic(installedDir, tx.TargetDir, tx.OpID) == nil
						}
					}
				}
				if done {
					completedOps[tx.OpID] = true
					madeProgress = true
					if !syncTxDirs(tx) || removeLifecycleTx(dataDir, tx.OpID) != nil {
						nextPending = append(nextPending, w)
					}
				} else {
					nextPending = append(nextPending, w)
				}
			case "reload":
				done, _ := restoreUncommittedReload(tx)
				if done {
					completedOps[tx.OpID] = true
					madeProgress = true
					if !syncTxDirs(tx) || removeLifecycleTx(dataDir, tx.OpID) != nil {
						nextPending = append(nextPending, w)
					}
				} else {
					nextPending = append(nextPending, w)
				}
			default:
				nextPending = append(nextPending, w)
			}
		}

		for _, w := range uninstallRound {
			tx := w.tx
			pkgSuperseded := slices.Contains(reg.SupersededPackageOps, tx.OpID)
			dataOK, dataMoved := restoreUninstallDirMoveEx(tx.DataDir, tx.DataBackupDir, tx.DataTrash)
			legacyOK, legacyMoved := restoreUninstallLegacyMoveEx(tx.LegacyDir, tx.LegacyTrash, tx.LegacyFiles)
			pkgOK := true
			pkgMoved := false
			if pkgSuperseded {
				prevCommitted := slices.Clone(reg.CommittedCleanups)
				prevPending := slices.Clone(reg.PendingCleanups)
				if promoteCommittedTrash(tx.packageTrashPaths()) {
					renamed, syncErr := saveRegistryWithSync(dataDir, *reg)
					if syncErr != nil {
						if !renamed {
							reg.CommittedCleanups = prevCommitted
							reg.PendingCleanups = prevPending
						}
						pkgOK = false
					} else {
						regDirty = false
					}
				}
			} else if dataOK && legacyOK {
				pkgOK, pkgMoved = restoreUninstallDirMoveEx(tx.TargetDir, tx.BackupDir, tx.BackupTrash)
			} else {
				pkgOK = false
			}
			if dataMoved || legacyMoved || pkgMoved {
				madeProgress = true
			}
			if pkgOK && dataOK && legacyOK {
				completedOps[tx.OpID] = true
				madeProgress = true
				if syncTxDirs(tx) {
					if removeLifecycleTx(dataDir, tx.OpID) == nil {
						if idx := slices.Index(reg.SupersededPackageOps, tx.OpID); idx >= 0 {
							reg.SupersededPackageOps = slices.Delete(reg.SupersededPackageOps, idx, idx+1)
							regDirty = true
						}
						continue
					}
				}
				nextPending = append(nextPending, w)
			} else {
				nextPending = append(nextPending, w)
			}
		}

		pending = nextPending
		if !madeProgress {
			break
		}
	}

	for _, w := range pending {
		tx := w.tx
		for _, tp := range tx.trashPaths() {
			trackedPaths[filepath.Clean(tp)] = true
		}
		if tx.StagingDir != "" {
			trackedPaths[filepath.Clean(tx.StagingDir)] = true
		}
		if tx.PluginID == "" || completedOps[tx.OpID] {
			continue
		}
		switch tx.Kind {
		case "install":
			if tx.TargetDir != "" {
				if _, statErr := os.Lstat(tx.TargetDir); statErr != nil {
					if !errors.Is(statErr, os.ErrNotExist) {
						skipLocalIDs[tx.PluginID] = true
					}
				} else {
					if tx.StagedFingerprint != "" {
						fullMatch, idMatch, idErr := matchesStagedDirErr(tx.TargetDir, tx.StagedFingerprint, tx.StagedIdentity)
						if idErr != nil || fullMatch || idMatch {
							skipLocalIDs[tx.PluginID] = true
						}
					} else if tx.StagedIdentity == "" {
						if _, existsInReg := reg.Plugins[tx.PluginID]; !existsInReg {
							skipLocalIDs[tx.PluginID] = true
						}
					} else {
						idMatch, idErr := sameStagedIdentityErr(tx.TargetDir, tx.StagedIdentity)
						if idErr != nil || idMatch {
							skipLocalIDs[tx.PluginID] = true
						}
					}
				}
			}
		case "reload":
			pendingRecoveryIDs[tx.PluginID] = true
			if tx.TargetDir != "" {
				if _, statErr := os.Lstat(tx.TargetDir); statErr != nil {
					if !errors.Is(statErr, os.ErrNotExist) {
						skipLocalIDs[tx.PluginID] = true
					}
				} else {
					hasBackup := false
					if tx.BackupDir != "" {
						if _, bakErr := os.Lstat(tx.BackupDir); bakErr == nil || !errors.Is(bakErr, os.ErrNotExist) {
							hasBackup = true
						}
					}
					if hasBackup || tx.StagedIdentity != "" || tx.NoBackup {
						fullMatch, idMatch, idErr := matchesStagedDirErr(tx.TargetDir, tx.StagedFingerprint, tx.StagedIdentity)
						if idErr != nil || fullMatch || idMatch {
							skipLocalIDs[tx.PluginID] = true
						}
					}
				}
			}
		case "uninstall":
			if !slices.Contains(reg.SupersededPackageOps, tx.OpID) {
				pendingRecoveryIDs[tx.PluginID] = true
			}
			if tx.hasDataBackup() {
				strandedData := false
				if tx.DataBackupDir != "" {
					if _, err := os.Lstat(tx.DataBackupDir); !errors.Is(err, os.ErrNotExist) {
						strandedData = true
					}
				}
				if tx.LegacyTrash != "" {
					if _, err := os.Lstat(tx.LegacyTrash); !errors.Is(err, os.ErrNotExist) {
						strandedData = true
					}
				}
				if strandedData {
					skipLocalIDs[tx.PluginID] = true
					pendingRecoveryIDs[tx.PluginID] = true
				}
			}
		}
	}

	if !walScanFailed && syncDir(dataDir) == nil {
		if len(reg.CommittedOps) > 0 {
			remainingOps := make([]string, 0, len(reg.CommittedOps))
			for _, opID := range reg.CommittedOps {
				if opID == "" {
					regDirty = true
					continue
				}
				if _, err := os.Lstat(lifecycleTxPath(dataDir, opID)); errors.Is(err, os.ErrNotExist) {
					regDirty = true
					continue
				}
				remainingOps = append(remainingOps, opID)
			}
			reg.CommittedOps = remainingOps
		}
		if len(reg.SupersededPackageOps) > 0 {
			remainingPkgOps := make([]string, 0, len(reg.SupersededPackageOps))
			for _, opID := range reg.SupersededPackageOps {
				if opID == "" {
					regDirty = true
					continue
				}
				if _, err := os.Lstat(lifecycleTxPath(dataDir, opID)); errors.Is(err, os.ErrNotExist) {
					regDirty = true
					continue
				}
				remainingPkgOps = append(remainingPkgOps, opID)
			}
			reg.SupersededPackageOps = remainingPkgOps
		}
		if reg.LastCommittedOp != "" {
			if _, err := os.Lstat(lifecycleTxPath(dataDir, reg.LastCommittedOp)); errors.Is(err, os.ErrNotExist) {
				reg.LastCommittedOp = ""
				regDirty = true
			} else if !slices.Contains(reg.CommittedOps, reg.LastCommittedOp) {
				reg.CommittedOps = append(reg.CommittedOps, reg.LastCommittedOp)
				regDirty = true
			}
		}
	}

	if len(reg.CommittedCleanups) > 0 {
		if syncDir(dataDir) == nil && syncDir(installedDir) == nil {
			remaining := make([]string, 0, len(reg.CommittedCleanups))
			for _, p := range reg.CommittedCleanups {
				if p == "" {
					regDirty = true
					continue
				}
				if err := removeDirForce(p); err != nil {
					remaining = append(remaining, p)
					trackedPaths[filepath.Clean(p)] = true
				} else {
					regDirty = true
				}
			}
			reg.CommittedCleanups = remaining
		} else {
			for _, p := range reg.CommittedCleanups {
				if p != "" {
					trackedPaths[filepath.Clean(p)] = true
				}
			}
		}
	}

	_, installedReadErr := os.ReadDir(installedDir)
	installedScanFailed := installedReadErr != nil && !errors.Is(installedReadErr, os.ErrNotExist)
	if installedScanFailed {
		for id := range reg.Plugins {
			pendingRecoveryIDs[id] = true
		}
	}

	if !walScanFailed && !installedScanFailed {
		if syncDir(dataDir) != nil {
			for _, p := range reg.PendingCleanups {
				if p != "" {
					trackedPaths[filepath.Clean(p)] = true
				}
			}
			for _, p := range reg.PendingQuarantines {
				if p != "" {
					trackedPaths[filepath.Clean(p)] = true
				}
			}
			for id := range reg.Plugins {
				pendingRecoveryIDs[id] = true
			}
		} else {
			if len(reg.PendingCleanups) > 0 {
				remaining := make([]string, 0, len(reg.PendingCleanups))
				for _, p := range reg.PendingCleanups {
					if p == "" {
						regDirty = true
						continue
					}
					base := filepath.Base(p)
					if strings.HasPrefix(base, ".uninstall-") || strings.HasPrefix(base, ".backup-") {
						if quarantineLegacyEntry(filepath.Dir(p), base) {
							regDirty = true
						} else {
							remaining = append(remaining, p)
							trackedPaths[filepath.Clean(p)] = true
						}
						continue
					}
					if err := removeDirForce(p); err != nil {
						remaining = append(remaining, p)
						trackedPaths[filepath.Clean(p)] = true
					} else {
						regDirty = true
					}
				}
				reg.PendingCleanups = remaining
			}

			if len(reg.PendingQuarantines) > 0 {
				remaining := make([]string, 0, len(reg.PendingQuarantines))
				for _, p := range reg.PendingQuarantines {
					if p == "" {
						regDirty = true
						continue
					}
					if quarantineLegacyEntry(filepath.Dir(p), filepath.Base(p)) {
						regDirty = true
					} else {
						remaining = append(remaining, p)
						trackedPaths[filepath.Clean(p)] = true
					}
				}
				reg.PendingQuarantines = remaining
			}

			if reconcileUntrackedLegacyBackups(dataDir, installedDir, reg, trackedPaths, pendingRecoveryIDs) {
				regDirty = true
			}
		}
	}
	if regDirty {
		_ = saveRegistry(dataDir, *reg)
	}

	if !walScanFailed && syncDir(installedDir) == nil {
		if entries, err := os.ReadDir(installedDir); err == nil {
			for _, entry := range entries {
				fullPath := filepath.Clean(filepath.Join(installedDir, entry.Name()))
				if strings.HasPrefix(entry.Name(), ".staging-") && !trackedPaths[fullPath] {
					_ = removeDirForce(fullPath)
				}
			}
		}
	}
	if !walScanFailed && syncDir(dataDir) == nil {
		if entries, err := os.ReadDir(dataDir); err == nil {
			for _, entry := range entries {
				name := entry.Name()
				if strings.HasPrefix(name, ".staging-") || strings.HasPrefix(name, ".lifecycle-tmp-") || strings.HasPrefix(name, ".registry-") {
					_ = removeDirForce(filepath.Join(dataDir, name))
				}
			}
		}
	}
	return skipLocalIDs, pendingRecoveryIDs, walScanFailed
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

func restoreUnmatchedMovedDir(stagedTarget, targetDir string) {
	if os.Rename(stagedTarget, targetDir) == nil {
		return
	}
	parent := filepath.Dir(targetDir)
	preserved := filepath.Join(parent, ".preserved-"+filepath.Base(targetDir)+"-"+newOpID())
	_ = os.Rename(stagedTarget, preserved)
}

func removeVerifiedPluginDirAtomic(installedDir, targetDir, tag, expectedFingerprint, expectedIdentity string, allowPlainToken bool) error {
	if targetDir == "" {
		return nil
	}
	if !allowPlainToken && isPlainTokenIdentity(expectedIdentity) {
		return errors.New("plain token identity cannot delete target")
	}
	if _, err := os.Lstat(targetDir); errors.Is(err, os.ErrNotExist) {
		return nil
	} else if err != nil {
		return err
	}
	if preMatch, _, preErr := matchesStagedDirErr(targetDir, expectedFingerprint, expectedIdentity); preErr != nil || !preMatch {
		return errors.New("target directory does not match staged package")
	}
	if beforeVerifiedMoveHook != nil {
		beforeVerifiedMoveHook(targetDir)
	}
	parent := filepath.Dir(targetDir)
	if parent == "" || parent == "." {
		parent = installedDir
	}
	verifyPath := filepath.Join(parent, ".verify-rm-"+tag+"-"+newOpID())
	if err := os.Rename(targetDir, verifyPath); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if postMatch, _, postErr := matchesStagedDirErr(verifyPath, expectedFingerprint, expectedIdentity); postErr != nil || !postMatch {
		restoreUnmatchedMovedDir(verifyPath, targetDir)
		return errors.New("moved directory no longer matches staged package")
	}
	trash := filepath.Join(parent, ".staging-rm-"+tag+"-"+newOpID())
	if err := os.Rename(verifyPath, trash); err != nil {
		restoreUnmatchedMovedDir(verifyPath, targetDir)
		return err
	}
	if err := syncDir(parent); err != nil {
		return err
	}
	_ = removeDirForce(trash)
	return nil
}

func removePluginDirAtomic(installedDir, targetDir, tag string) error {
	if targetDir == "" {
		return nil
	}
	if _, err := os.Lstat(targetDir); errors.Is(err, os.ErrNotExist) {
		return nil
	} else if err != nil {
		return err
	}
	parent := installedDir
	if parent == "" {
		parent = filepath.Dir(targetDir)
	}
	trash := filepath.Join(parent, ".staging-rm-"+tag+"-"+newOpID())
	if err := os.Rename(targetDir, trash); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if err := syncDir(parent); err != nil {
		return err
	}
	_ = removeDirForce(trash)
	return nil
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
	if err := ensureDirDurable(installedDir); err != nil {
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
		relSlash := filepath.ToSlash(rel)
		if strings.EqualFold(relSlash, stageIdentityFile) {
			if relSlash == stageIdentityFile && !d.IsDir() {
				info, infoErr := d.Info()
				if infoErr != nil {
					return infoErr
				}
				if info.Mode().IsRegular() {
					return nil
				}
			}
			stageProblem = &plugins.DiagnosticError{
				Diagnostics: []plugins.Diagnostic{{File: relSlash, Message: "Reserved host metadata filename is not allowed."}},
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
		if files > stageMaxFiles || totalBytes > stageMaxBytes {
			stageProblem = &plugins.DiagnosticError{
				Diagnostics: []plugins.Diagnostic{{File: filepath.ToSlash(rel), Message: "Plugin exceeds the file count or size limit."}},
			}
			return fs.SkipAll
		}
		remaining := stageMaxBytes - totalBytes
		if info.Size() > remaining {
			stageProblem = &plugins.DiagnosticError{
				Diagnostics: []plugins.Diagnostic{{File: filepath.ToSlash(rel), Message: "Plugin exceeds the file count or size limit."}},
			}
			return fs.SkipAll
		}
		written, copyErr := copyRegularFile(srcPath, dstPath, remaining)
		totalBytes += written
		if errors.Is(copyErr, errStageSizeExceeded) || totalBytes > stageMaxBytes {
			stageProblem = &plugins.DiagnosticError{
				Diagnostics: []plugins.Diagnostic{{File: filepath.ToSlash(rel), Message: "Plugin exceeds the file count or size limit."}},
			}
			return fs.SkipAll
		}
		return copyErr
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
	if _, err := writeStageIdentity(stagingDir); err != nil {
		return "", plugins.Manifest{}, failure(protocol.CodeInternalError, "staging_sync_failed")
	}
	if err := syncDirTree(stagingDir); err != nil {
		return "", plugins.Manifest{}, failure(protocol.CodeInternalError, "staging_sync_failed")
	}
	keepStaging = true
	return stagingDir, manifest, nil
}

func copyRegularFile(srcPath, dstPath string, maxSize int64) (int64, error) {
	if maxSize < 0 {
		return 0, errStageSizeExceeded
	}
	src, err := os.Open(srcPath)
	if err != nil {
		return 0, err
	}
	defer src.Close()
	if err := os.MkdirAll(filepath.Dir(dstPath), 0o700); err != nil {
		return 0, err
	}
	dst, err := os.OpenFile(dstPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return 0, err
	}
	n, copyErr := io.Copy(dst, io.LimitReader(src, maxSize+1))
	var syncErr error
	if copyErr == nil && n <= maxSize {
		syncErr = dst.Sync()
	}
	closeErr := dst.Close()
	if copyErr != nil {
		return n, copyErr
	}
	if n > maxSize {
		return n, errStageSizeExceeded
	}
	if syncErr != nil {
		return n, syncErr
	}
	if closeErr != nil {
		return n, closeErr
	}
	return n, nil
}

type directorySwap struct {
	targetDir         string
	backupDir         string
	stagedFingerprint string
	stagedIdentity    string
	hadTarget         bool
}

func swapBackupPath(stagingDir, targetDir, installedDir string) string {
	return filepath.Join(installedDir, ".backup-"+filepath.Base(targetDir)+"."+filepath.Base(stagingDir))
}

func beginDirectorySwapTo(stagingDir, targetDir, backupDir, stagedFingerprint, stagedIdentity string) (*directorySwap, bool, error) {
	hadTarget := false
	if _, err := os.Lstat(targetDir); err == nil {
		if backupDir == "" {
			return nil, false, errors.New("unexpected existing target directory")
		}
		hadTarget = true
		if err := os.Rename(targetDir, backupDir); err != nil {
			return nil, false, err
		}
	} else if errors.Is(err, os.ErrNotExist) {
		if backupDir != "" {
			return nil, false, errors.New("expected target directory disappeared")
		}
	} else {
		return nil, false, err
	}
	if err := os.Rename(stagingDir, targetDir); err != nil {
		if hadTarget {
			if os.Rename(backupDir, targetDir) != nil {
				return nil, true, err
			}
		}
		return nil, false, err
	}
	return &directorySwap{
		targetDir:         targetDir,
		backupDir:         backupDir,
		stagedFingerprint: stagedFingerprint,
		stagedIdentity:    stagedIdentity,
		hadTarget:         hadTarget,
	}, false, nil
}

func beginDirectorySwap(stagingDir, targetDir, installedDir string) (*directorySwap, error) {
	backupDir := swapBackupPath(stagingDir, targetDir, installedDir)
	_ = removeDirForce(backupDir)
	if _, err := os.Lstat(targetDir); errors.Is(err, os.ErrNotExist) {
		backupDir = ""
	}
	stagedFP, _ := hashDir(stagingDir)
	stagedID, _ := dirIdentity(stagingDir)
	swap, _, err := beginDirectorySwapTo(stagingDir, targetDir, backupDir, stagedFP, stagedID)
	return swap, err
}

func (s *directorySwap) commit() error {
	if s == nil || !s.hadTarget {
		return nil
	}
	return removeDirForce(s.backupDir)
}

func (s *directorySwap) rollback() error {
	if s == nil {
		return nil
	}
	if !s.hadTarget {
		if s.stagedFingerprint != "" {
			return removeVerifiedPluginDirAtomic(filepath.Dir(s.targetDir), s.targetDir, "swap", s.stagedFingerprint, s.stagedIdentity, true)
		}
		return removePluginDirAtomic(filepath.Dir(s.targetDir), s.targetDir, "swap")
	}
	_, err := os.Lstat(s.targetDir)
	if err == nil {
		if s.stagedFingerprint != "" {
			if fullMatch, _, idErr := matchesStagedDirErr(s.targetDir, s.stagedFingerprint, s.stagedIdentity); idErr != nil || !fullMatch {
				return errors.New("target directory no longer matches staged package")
			}
		}
		if beforeVerifiedMoveHook != nil {
			beforeVerifiedMoveHook(s.targetDir)
		}
		verifyTarget := filepath.Join(filepath.Dir(s.targetDir), ".verify-rollback-"+newOpID())
		if renErr := os.Rename(s.targetDir, verifyTarget); renErr != nil {
			return renErr
		}
		if s.stagedFingerprint != "" {
			if postMatch, _, postErr := matchesStagedDirErr(verifyTarget, s.stagedFingerprint, s.stagedIdentity); postErr != nil || !postMatch {
				restoreUnmatchedMovedDir(verifyTarget, s.targetDir)
				return errors.New("moved directory no longer matches staged package")
			}
		}
		stagedTarget := filepath.Join(filepath.Dir(s.targetDir), ".staging-rollback-"+newOpID())
		if renErr := os.Rename(verifyTarget, stagedTarget); renErr != nil {
			restoreUnmatchedMovedDir(verifyTarget, s.targetDir)
			return renErr
		}
		if renErr := os.Rename(s.backupDir, s.targetDir); renErr != nil {
			restoreUnmatchedMovedDir(stagedTarget, s.targetDir)
			return renErr
		}
		_ = removeDirForce(stagedTarget)
		return nil
	}
	if errors.Is(err, os.ErrNotExist) {
		return os.Rename(s.backupDir, s.targetDir)
	}
	return err
}

func swapDirectoryAtomic(stagingDir, targetDir, installedDir string) error {
	swap, err := beginDirectorySwap(stagingDir, targetDir, installedDir)
	if err != nil {
		return err
	}
	_ = swap.commit()
	return nil
}

type directoryRemove struct {
	targetDir   string
	trashParent string
	backupDir   string
	hadTarget   bool
	executed    bool
}

func prepareDirectoryRemove(targetDir, parentDir, pluginID string) (*directoryRemove, error) {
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
	return &directoryRemove{
		targetDir:   targetDir,
		trashParent: trashParent,
		backupDir:   filepath.Join(trashParent, "plugin"),
		hadTarget:   true,
	}, nil
}

func beginDirectoryRemove(targetDir, parentDir, pluginID string) (*directoryRemove, error) {
	rem, err := prepareDirectoryRemove(targetDir, parentDir, pluginID)
	if err != nil {
		return nil, err
	}
	if err := rem.execute(); err != nil {
		rem.discardPrepared()
		return nil, err
	}
	return rem, nil
}

func (r *directoryRemove) hasWork() bool {
	return r != nil && r.hadTarget && r.trashParent != ""
}

func (r *directoryRemove) trashPath() string {
	if !r.hasWork() {
		return ""
	}
	return r.trashParent
}

func (r *directoryRemove) discardPrepared() {
	if r != nil && r.hadTarget && !r.executed && r.trashParent != "" {
		_ = removeDirForce(r.trashParent)
	}
}

func (r *directoryRemove) execute() error {
	if !r.hasWork() {
		return nil
	}
	if err := os.Rename(r.targetDir, r.backupDir); err != nil {
		return err
	}
	r.executed = true
	return nil
}

func (r *directoryRemove) commit() error {
	if !r.hasWork() {
		return nil
	}
	return removeDirForce(r.trashParent)
}

func (r *directoryRemove) rollback() error {
	if !r.hasWork() {
		return nil
	}
	if !r.executed {
		_ = removeDirForce(r.trashParent)
		return nil
	}
	if err := os.Rename(r.backupDir, r.targetDir); err != nil {
		return err
	}
	r.executed = false
	_ = removeDirForce(r.trashParent)
	return nil
}

type legacyFilesRemove struct {
	dir         string
	trashParent string
	files       []string
	moved       []string
}

func prepareLegacyFilesRemove(dir string, names []string) (*legacyFilesRemove, error) {
	existing := make([]string, 0, len(names))
	for _, name := range names {
		_, err := os.Lstat(filepath.Join(dir, name))
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		existing = append(existing, name)
	}
	if len(existing) == 0 {
		return &legacyFilesRemove{dir: dir}, nil
	}
	trashParent, err := os.MkdirTemp(dir, ".uninstall-installed-legacy.")
	if err != nil {
		return nil, err
	}
	return &legacyFilesRemove{
		dir:         dir,
		trashParent: trashParent,
		files:       existing,
	}, nil
}

func (r *legacyFilesRemove) hasWork() bool {
	return r != nil && r.trashParent != "" && len(r.files) > 0
}

func (r *legacyFilesRemove) trashPath() string {
	if !r.hasWork() {
		return ""
	}
	return r.trashParent
}

func (r *legacyFilesRemove) discardPrepared() {
	if r != nil && len(r.moved) == 0 && r.trashParent != "" {
		_ = removeDirForce(r.trashParent)
	}
}

func (r *legacyFilesRemove) execute() error {
	if !r.hasWork() {
		return nil
	}
	for _, name := range r.files {
		src := filepath.Join(r.dir, name)
		dst := filepath.Join(r.trashParent, name)
		if err := os.Rename(src, dst); err != nil {
			return err
		}
		r.moved = append(r.moved, name)
	}
	return nil
}

func (r *legacyFilesRemove) commit() error {
	if !r.hasWork() {
		return nil
	}
	return removeDirForce(r.trashParent)
}

func (r *legacyFilesRemove) rollback() error {
	if !r.hasWork() {
		return nil
	}
	if len(r.moved) == 0 {
		_ = removeDirForce(r.trashParent)
		return nil
	}
	var errs []error
	remaining := make([]string, 0)
	for _, name := range r.moved {
		src := filepath.Join(r.trashParent, name)
		dst := filepath.Join(r.dir, name)
		if err := os.Rename(src, dst); err != nil {
			errs = append(errs, err)
			remaining = append(remaining, name)
		}
	}
	r.moved = remaining
	if len(errs) > 0 {
		return errors.Join(errs...)
	}
	_ = removeDirForce(r.trashParent)
	return nil
}
