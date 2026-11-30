package main

import (
	"encoding/json"
	"encoding/json/jsontext"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/oulkurt/Xtwork-v2/plugin-host/internal/protocol"
)

const notifyLimitPerMinute = 10

type notifyParams struct {
	Title string `json:"title"`
	Body  string `json:"body"`
	ID    string `json:"id"`
	Group string `json:"group"`
}

type notifyEventPayload struct {
	PluginID string `json:"pluginId"`
	ID       string `json:"id"`
	Title    string `json:"title"`
	Body     string `json:"body"`
	Group    string `json:"group,omitempty"`
}

type pluginNotifier struct {
	mu       sync.Mutex
	pluginID string
	now      func() time.Time
	times    []time.Time
	seq      uint64
	emit     func(event string, payload any)
	audit    *auditStore
}

func newPluginNotifier(pluginID string, now func() time.Time, emit func(string, any), audit *auditStore) *pluginNotifier {
	if now == nil {
		now = time.Now
	}
	return &pluginNotifier{
		pluginID: pluginID,
		now:      now,
		emit:     emit,
		audit:    audit,
	}
}

func (n *pluginNotifier) call(method string, params jsontext.Value) (jsontext.Value, *protocol.Error) {
	if method != "notify" {
		return nil, failure(protocol.CodeSchemaInvalid, "")
	}
	args, ok := arguments(params, 1, 1)
	if !ok {
		return nil, failure(protocol.CodeSchemaInvalid, "")
	}
	var req notifyParams
	if json.Unmarshal(args[0], &req) != nil {
		return nil, failure(protocol.CodeSchemaInvalid, "")
	}
	title := strings.TrimSpace(req.Title)
	titleRunes := utf8.RuneCountInString(title)
	if titleRunes < 1 || titleRunes > 100 {
		return nil, failure(protocol.CodeSchemaInvalid, "invalid_title")
	}
	bodyRunes := utf8.RuneCountInString(req.Body)
	if bodyRunes > 500 {
		return nil, failure(protocol.CodeSchemaInvalid, "body_too_long")
	}
	if utf8.RuneCountInString(req.ID) > 128 || utf8.RuneCountInString(req.Group) > 64 {
		return nil, failure(protocol.CodeSchemaInvalid, "")
	}

	now := n.now().UTC()
	n.mu.Lock()
	cutoff := now.Add(-time.Minute)
	kept := n.times[:0]
	for _, at := range n.times {
		if at.After(cutoff) {
			kept = append(kept, at)
		}
	}
	n.times = kept
	if len(n.times) >= notifyLimitPerMinute {
		n.mu.Unlock()
		if n.audit != nil {
			n.audit.record(auditRecord{
				TS:       now.Format(time.RFC3339Nano),
				PluginID: n.pluginID,
				Kind:     "notify",
				Name:     req.ID,
				OK:       false,
				Error:    string(protocol.CodeQuotaExceeded),
				Summary:  title,
			})
		}
		return nil, wireError(protocol.CodeQuotaExceeded)
	}
	n.times = append(n.times, now)
	n.seq++
	id := strings.TrimSpace(req.ID)
	if id == "" {
		id = fmt.Sprintf("%s-%d-%d", n.pluginID, now.UnixNano(), n.seq)
	}
	n.mu.Unlock()

	payload := notifyEventPayload{
		PluginID: n.pluginID,
		ID:       id,
		Title:    title,
		Body:     req.Body,
		Group:    strings.TrimSpace(req.Group),
	}
	if n.emit != nil {
		n.emit("server.notify", payload)
	}
	if n.audit != nil {
		n.audit.record(auditRecord{
			TS:       now.Format(time.RFC3339Nano),
			PluginID: n.pluginID,
			Kind:     "notify",
			Name:     id,
			OK:       true,
			Summary:  title,
		})
	}
	return resultJSON(map[string]any{"id": id, "sent": true})
}
