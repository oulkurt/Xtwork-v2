package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"time"
)

const (
	maxAuditMemory   = 1000
	maxAuditFileSize = 1 << 20
)

type auditRecord struct {
	TS       string `json:"ts"`
	PluginID string `json:"pluginId"`
	Kind     string `json:"kind"`
	Name     string `json:"name"`
	ThreadID string `json:"threadId,omitempty"`
	OK       bool   `json:"ok"`
	Error    string `json:"error,omitempty"`
	Summary  string `json:"summary,omitempty"`
}

type auditStore struct {
	mu       sync.Mutex
	filename string
	loaded   bool
	records  []auditRecord
}

func newAuditStore(dataDir string) (*auditStore, error) {
	return &auditStore{
		filename: filepath.Join(dataDir, "audit.jsonl"),
		records:  []auditRecord{},
	}, nil
}

func (a *auditStore) ensureLoadedLocked() error {
	if a.loaded {
		return nil
	}
	if err := a.load(); err != nil {
		return err
	}
	a.loaded = true
	return nil
}

func (a *auditStore) load() error {
	file, err := os.Open(a.filename)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer file.Close()
	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 0, 16*1024), 256*1024)
	var loaded []auditRecord
	for scanner.Scan() {
		line := scanner.Bytes()
		if len(line) == 0 {
			continue
		}
		var rec auditRecord
		if json.Unmarshal(line, &rec) == nil && rec.PluginID != "" {
			loaded = append(loaded, rec)
			if len(loaded) > maxAuditMemory {
				loaded = loaded[len(loaded)-maxAuditMemory:]
			}
		}
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	a.records = loaded
	return nil
}

func (a *auditStore) record(rec auditRecord) {
	if a == nil {
		return
	}
	if rec.TS == "" {
		rec.TS = time.Now().UTC().Format(time.RFC3339Nano)
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	_ = a.appendLine(rec)
	if a.loaded {
		a.records = append(a.records, rec)
		if len(a.records) > maxAuditMemory {
			a.records = a.records[len(a.records)-maxAuditMemory:]
		}
	}
}

func (a *auditStore) appendLine(rec auditRecord) error {
	dir := filepath.Dir(a.filename)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if info, err := os.Stat(a.filename); err == nil && info.Size() >= maxAuditFileSize {
		if err := a.compactLocked(); err != nil {
			return err
		}
	}
	line, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	file, err := os.OpenFile(a.filename, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	defer file.Close()
	if _, err := file.Write(append(line, '\n')); err != nil {
		return err
	}
	return nil
}

func (a *auditStore) compactLocked() error {
	if err := a.ensureLoadedLocked(); err != nil {
		return err
	}
	keep := a.records
	if len(keep) > maxAuditMemory/2 {
		keep = keep[len(keep)-maxAuditMemory/2:]
	}
	tmp, err := os.CreateTemp(filepath.Dir(a.filename), ".audit-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	for _, rec := range keep {
		line, err := json.Marshal(rec)
		if err != nil {
			_ = tmp.Close()
			return err
		}
		if _, err := tmp.Write(append(line, '\n')); err != nil {
			_ = tmp.Close()
			return err
		}
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), a.filename)
}

func (a *auditStore) query(pluginID string, limit int) ([]auditRecord, error) {
	if a == nil {
		return []auditRecord{}, nil
	}
	if limit <= 0 {
		limit = 50
	}
	if limit > 500 {
		limit = 500
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if err := a.ensureLoadedLocked(); err != nil {
		return nil, err
	}
	result := make([]auditRecord, 0, min(limit, len(a.records)))
	for i := len(a.records) - 1; i >= 0 && len(result) < limit; i-- {
		rec := a.records[i]
		if pluginID != "" && rec.PluginID != pluginID {
			continue
		}
		result = append(result, rec)
	}
	return result, nil
}
