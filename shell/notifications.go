package main

import (
	"bufio"
	"container/list"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"
)

const (
	pluginEventsPath                  = "/api/xtwork/plugins/events"
	defaultNotificationDedupCapacity  = 1024
	defaultNotificationInitialBackoff = 500 * time.Millisecond
	defaultNotificationMaxBackoff     = 30 * time.Second
	defaultNotificationHealthyWindow  = 5 * time.Second
	maxSSELineBytes                   = 4 * 1024 * 1024
)

type pluginNotifyEvent struct {
	PluginID string `json:"pluginId"`
	ID       string `json:"id"`
	Title    string `json:"title"`
	Body     string `json:"body"`
	Group    string `json:"group"`
}

type sseFrame struct {
	event string
	id    string
	data  string
}

type notificationDeduper struct {
	mu      sync.Mutex
	cap     int
	entries map[string]*list.Element
	order   *list.List
}

func newNotificationDeduper(capacity int) *notificationDeduper {
	if capacity <= 0 {
		capacity = defaultNotificationDedupCapacity
	}
	return &notificationDeduper{
		cap:     capacity,
		entries: make(map[string]*list.Element, capacity),
		order:   list.New(),
	}
}

func (d *notificationDeduper) seen(id string) bool {
	if id == "" || d.cap <= 0 {
		return false
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if elem, ok := d.entries[id]; ok {
		d.order.MoveToFront(elem)
		return true
	}
	elem := d.order.PushFront(id)
	d.entries[id] = elem
	if d.order.Len() > d.cap {
		oldest := d.order.Back()
		if oldest != nil {
			d.order.Remove(oldest)
			delete(d.entries, oldest.Value.(string))
		}
	}
	return false
}

type notificationSubscriber struct {
	origin          string
	tokenSource     func(context.Context) (string, error)
	invalidateToken func(string)
	show            func(notificationOptions) error
	client          *http.Client
	deduper         *notificationDeduper
	initialBackoff  time.Duration
	maxBackoff      time.Duration
	healthyWindow   time.Duration
}

func newNotificationSubscriber(d *Desktop) *notificationSubscriber {
	return &notificationSubscriber{
		origin:          d.server.origin,
		tokenSource:     d.server.bearerToken,
		invalidateToken: d.server.invalidateToken,
		show:            d.ShowNotification,
		client: &http.Client{
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
		deduper:        newNotificationDeduper(defaultNotificationDedupCapacity),
		initialBackoff: defaultNotificationInitialBackoff,
		maxBackoff:     defaultNotificationMaxBackoff,
		healthyWindow:  defaultNotificationHealthyWindow,
	}
}

func (d *Desktop) startNotificationSubscriber(ctx context.Context) {
	if d.server == nil || ctx.Err() != nil {
		return
	}
	d.notifyMu.Lock()
	if d.notifyStopped {
		d.notifyMu.Unlock()
		return
	}
	sub := newNotificationSubscriber(d)
	d.notifyWg.Add(1)
	d.notifyMu.Unlock()
	go func() {
		defer d.notifyWg.Done()
		sub.run(ctx)
	}()
}

func (d *Desktop) waitNotifications() {
	d.notifyMu.Lock()
	d.notifyStopped = true
	d.notifyMu.Unlock()
	d.notifyWg.Wait()
}

func (s *notificationSubscriber) run(ctx context.Context) {
	initial := s.initialBackoff
	if initial <= 0 {
		initial = defaultNotificationInitialBackoff
	}
	maxBackoff := s.maxBackoff
	if maxBackoff < initial {
		maxBackoff = max(defaultNotificationMaxBackoff, initial)
	}
	healthyWindow := s.healthyWindow
	if healthyWindow <= 0 {
		healthyWindow = defaultNotificationHealthyWindow
	}
	backoff := initial
	for {
		if ctx.Err() != nil {
			return
		}
		start := time.Now()
		receivedFrame, err := s.subscribeOnce(ctx)
		if ctx.Err() != nil {
			return
		}
		if receivedFrame || (err == nil && time.Since(start) >= healthyWindow) {
			backoff = initial
		}
		timer := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		backoff = min(backoff*2, maxBackoff)
	}
}

func (s *notificationSubscriber) subscribeOnce(ctx context.Context) (bool, error) {
	if s.tokenSource == nil {
		return false, errors.New("missing token source")
	}
	token, err := s.tokenSource(ctx)
	if err != nil {
		return false, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(s.origin, "/")+pluginEventsPath, nil)
	if err != nil {
		return false, err
	}
	req.Header.Set("Accept", "text/event-stream")
	req.Header.Set("Cache-Control", "no-cache")
	req.Header.Set("Authorization", "Bearer "+token)

	client := s.client
	if client == nil {
		client = &http.Client{
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		}
	}
	res, err := client.Do(req)
	if err != nil {
		return false, err
	}
	defer res.Body.Close()

	if res.StatusCode == http.StatusUnauthorized {
		if s.invalidateToken != nil {
			s.invalidateToken(token)
		}
		return false, errors.New("plugin events unauthorized")
	}
	if res.StatusCode != http.StatusOK {
		return false, fmt.Errorf("plugin events returned HTTP %d", res.StatusCode)
	}

	receivedFrame := false
	err = readSSEFrames(res.Body, func(frame sseFrame) {
		receivedFrame = true
		s.handleFrame(frame)
	})
	return receivedFrame, err
}

func (s *notificationSubscriber) handleFrame(frame sseFrame) {
	if frame.event != "plugin.notify" || strings.TrimSpace(frame.data) == "" {
		return
	}
	var payload pluginNotifyEvent
	if err := json.Unmarshal([]byte(frame.data), &payload); err != nil {
		return
	}
	if strings.TrimSpace(payload.Title) == "" {
		return
	}
	dedupID := strings.TrimSpace(payload.ID)
	if dedupID != "" && s.deduper != nil && s.deduper.seen(dedupID) {
		return
	}
	if s.show != nil {
		_ = s.show(notificationOptions{
			ID:    payload.ID,
			Title: payload.Title,
			Body:  payload.Body,
			Group: payload.Group,
		})
	}
}

func readSSEFrames(r io.Reader, onFrame func(sseFrame)) error {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 0, 16*1024), maxSSELineBytes)

	var (
		eventType string
		eventID   string
		dataLines []string
		hasField  bool
	)
	for scanner.Scan() {
		line := scanner.Text()
		if line == "" {
			if hasField {
				onFrame(sseFrame{
					event: eventType,
					id:    eventID,
					data:  strings.Join(dataLines, "\n"),
				})
				eventType = ""
				eventID = ""
				dataLines = nil
				hasField = false
			}
			continue
		}
		if strings.HasPrefix(line, ":") {
			continue
		}
		field, value, found := strings.Cut(line, ":")
		if found && strings.HasPrefix(value, " ") {
			value = value[1:]
		}
		switch field {
		case "event":
			eventType = value
			hasField = true
		case "data":
			dataLines = append(dataLines, value)
			hasField = true
		case "id":
			if !strings.ContainsRune(value, 0) {
				eventID = value
				hasField = true
			}
		}
	}
	return scanner.Err()
}
