package main

import (
	"encoding/json"
	"encoding/json/jsontext"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"

	"github.com/oulkurt/Xtwork-v2/plugin-host/internal/protocol"
)

const (
	maxSchedulesPerPlugin = 256
	maxSchedulePayload    = 64 << 10
	scheduleCatchupWindow = 7 * 24 * time.Hour
)

type scheduleEntry struct {
	ID          string          `json:"id"`
	At          string          `json:"at"`
	Repeat      string          `json:"repeat,omitempty"`
	Payload     json.RawMessage `json:"payload,omitempty"`
	LastFiredAt string          `json:"lastFiredAt,omitempty"`
}

type scheduleSetInput struct {
	At      string          `json:"at"`
	Repeat  string          `json:"repeat"`
	Payload json.RawMessage `json:"payload"`
}

type pluginScheduler struct {
	mu       sync.Mutex
	filename string
	loaded   bool
	items    map[string]scheduleEntry
}

func newPluginScheduler(dataDir, pluginID string) *pluginScheduler {
	return &pluginScheduler{
		filename: filepath.Join(dataDir, pluginID, "schedules.json"),
		items:    make(map[string]scheduleEntry),
	}
}

func (s *pluginScheduler) invalidateCache() {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.loaded = false
	s.items = make(map[string]scheduleEntry)
	s.mu.Unlock()
}

func (s *pluginScheduler) loadLocked() error {
	if s.loaded {
		return nil
	}
	data, err := os.ReadFile(s.filename)
	if errors.Is(err, os.ErrNotExist) {
		s.items = make(map[string]scheduleEntry)
		s.loaded = true
		return nil
	}
	if err != nil {
		return err
	}
	var items map[string]scheduleEntry
	if json.Unmarshal(data, &items) != nil || items == nil {
		return errors.New("invalid plugin schedule file")
	}
	if len(items) > maxSchedulesPerPlugin {
		return errors.New("schedule limit exceeded")
	}
	s.items = items
	s.loaded = true
	return nil
}

func (s *pluginScheduler) persistLocked(next map[string]scheduleEntry) error {
	dir := filepath.Dir(s.filename)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	file, err := os.CreateTemp(dir, ".schedules-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	enc := json.NewEncoder(file)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(next); err != nil {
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
	return os.Rename(file.Name(), s.filename)
}

func cloneScheduleMap(src map[string]scheduleEntry) map[string]scheduleEntry {
	dst := make(map[string]scheduleEntry, len(src))
	for k, v := range src {
		if len(v.Payload) > 0 {
			v.Payload = append(json.RawMessage(nil), v.Payload...)
		}
		dst[k] = v
	}
	return dst
}

func validScheduleID(id string) bool {
	return len(id) > 0 && len(id) <= 128 && keyPattern.MatchString(id)
}

func parseScheduleTime(raw string) (time.Time, error) {
	if t, err := time.Parse(time.RFC3339Nano, raw); err == nil {
		return t, nil
	}
	return time.Parse(time.RFC3339, raw)
}

func (s *pluginScheduler) call(method string, params jsontext.Value) (jsontext.Value, *protocol.Error) {
	switch method {
	case "set":
		args, ok := arguments(params, 2, 2)
		if !ok {
			return nil, failure(protocol.CodeSchemaInvalid, "")
		}
		id, ok := stringArg(args[0])
		if !ok || !validScheduleID(id) {
			return nil, failure(protocol.CodeSchemaInvalid, "")
		}
		var input scheduleSetInput
		if json.Unmarshal(args[1], &input) != nil {
			return nil, failure(protocol.CodeSchemaInvalid, "")
		}
		atTime, err := parseScheduleTime(input.At)
		if err != nil {
			return nil, failure(protocol.CodeSchemaInvalid, "invalid_at")
		}
		switch input.Repeat {
		case "", "daily", "weekly", "monthly":
		default:
			return nil, failure(protocol.CodeSchemaInvalid, "invalid_repeat")
		}
		if len(input.Payload) > maxSchedulePayload {
			return nil, failure(protocol.CodeSchemaInvalid, "payload_too_large")
		}
		var payloadCopy json.RawMessage
		if len(input.Payload) > 0 {
			payloadCopy = append(json.RawMessage(nil), input.Payload...)
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		if err := s.loadLocked(); err != nil {
			return nil, failure(protocol.CodeInternalError, "schedule_unavailable")
		}
		if _, exists := s.items[id]; !exists && len(s.items) >= maxSchedulesPerPlugin {
			return nil, wireError(protocol.CodeQuotaExceeded)
		}
		entry := scheduleEntry{
			ID:      id,
			At:      atTime.UTC().Format(time.RFC3339Nano),
			Repeat:  input.Repeat,
			Payload: payloadCopy,
		}
		next := cloneScheduleMap(s.items)
		next[id] = entry
		if err := s.persistLocked(next); err != nil {
			return nil, failure(protocol.CodeInternalError, "schedule_unavailable")
		}
		s.items = next
		return resultJSON(entry)

	case "cancel":
		args, ok := arguments(params, 1, 1)
		if !ok {
			return nil, failure(protocol.CodeSchemaInvalid, "")
		}
		id, ok := stringArg(args[0])
		if !ok || !validScheduleID(id) {
			return nil, failure(protocol.CodeSchemaInvalid, "")
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		if err := s.loadLocked(); err != nil {
			return nil, failure(protocol.CodeInternalError, "schedule_unavailable")
		}
		_, existed := s.items[id]
		if existed {
			next := cloneScheduleMap(s.items)
			delete(next, id)
			if err := s.persistLocked(next); err != nil {
				return nil, failure(protocol.CodeInternalError, "schedule_unavailable")
			}
			s.items = next
		}
		return resultJSON(map[string]any{"cancelled": existed})

	case "list":
		if _, ok := arguments(params, 0, 0); !ok {
			return nil, failure(protocol.CodeSchemaInvalid, "")
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		if err := s.loadLocked(); err != nil {
			return nil, failure(protocol.CodeInternalError, "schedule_unavailable")
		}
		out := make([]scheduleEntry, 0, len(s.items))
		for _, item := range s.items {
			out = append(out, item)
		}
		sort.Slice(out, func(i, j int) bool {
			if out[i].At == out[j].At {
				return out[i].ID < out[j].ID
			}
			return out[i].At < out[j].At
		})
		return resultJSON(out)

	default:
		return nil, failure(protocol.CodeSchemaInvalid, "")
	}
}

func advanceScheduleOnce(t time.Time, repeat string, loc *time.Location) time.Time {
	if loc == nil {
		loc = time.UTC
	}
	local := t.In(loc)
	switch repeat {
	case "daily":
		return local.AddDate(0, 0, 1)
	case "weekly":
		return local.AddDate(0, 0, 7)
	case "monthly":
		return local.AddDate(0, 1, 0)
	default:
		return t
	}
}

func (s *pluginScheduler) takeDue(now time.Time, loc *time.Location) []scheduleEntry {
	nowUTC := now.UTC()
	cutoff := nowUTC.Add(-scheduleCatchupWindow)

	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.loadLocked(); err != nil || len(s.items) == 0 {
		return nil
	}

	var due []scheduleEntry
	var next map[string]scheduleEntry
	ensureNext := func() {
		if next == nil {
			next = cloneScheduleMap(s.items)
		}
	}

	for id, item := range s.items {
		atTime, err := parseScheduleTime(item.At)
		if err != nil {
			ensureNext()
			delete(next, id)
			continue
		}
		if atTime.After(nowUTC) {
			continue
		}
		if item.Repeat == "" {
			ensureNext()
			delete(next, id)
			if !atTime.Before(cutoff) {
				due = append(due, item)
			}
			continue
		}
		cur := atTime
		for cur.Before(cutoff) {
			cur = advanceScheduleOnce(cur, item.Repeat, loc)
		}
		if !cur.After(nowUTC) {
			due = append(due, item)
			for !cur.After(nowUTC) {
				cur = advanceScheduleOnce(cur, item.Repeat, loc)
			}
			ensureNext()
			updated := item
			updated.At = cur.UTC().Format(time.RFC3339Nano)
			updated.LastFiredAt = nowUTC.Format(time.RFC3339Nano)
			next[id] = updated
		} else if !cur.Equal(atTime) {
			ensureNext()
			updated := item
			updated.At = cur.UTC().Format(time.RFC3339Nano)
			next[id] = updated
		}
	}

	if next != nil {
		if err := s.persistLocked(next); err == nil {
			s.items = next
		}
	}

	sort.Slice(due, func(i, j int) bool {
		if due[i].At == due[j].At {
			return due[i].ID < due[j].ID
		}
		return due[i].At < due[j].At
	})
	return due
}
