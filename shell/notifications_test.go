package main

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo"
)

func TestReadSSEFrames(t *testing.T) {
	raw := strings.Join([]string{
		": keepalive",
		"",
		"event: plugin.snapshotChanged",
		"data: {\"plugins\":[]}",
		"",
		"event: plugin.notify",
		"id: evt-1",
		"data: {\"pluginId\":\"todo\",",
		"data: \"id\":\"n1\",\"title\":\"Task\",\"body\":\"Due\",\"group\":\"todo\"}",
		"",
		"event: plugin.notify",
		"data: {\"id\":\"n2\",\"title\":\"Done\"}",
		"",
		"event: plugin.notify",
		"data: {\"id\":\"incomplete\"",
	}, "\r\n")

	var frames []sseFrame
	if err := readSSEFrames(strings.NewReader(raw), func(frame sseFrame) {
		frames = append(frames, frame)
	}); err != nil {
		t.Fatalf("unexpected SSE parse error: %v", err)
	}
	if len(frames) != 3 {
		t.Fatalf("got %d frames, want 3: %+v", len(frames), frames)
	}
	if frames[0].event != "plugin.snapshotChanged" || frames[0].data != `{"plugins":[]}` {
		t.Fatalf("unexpected frame 0: %+v", frames[0])
	}
	if frames[1].event != "plugin.notify" || frames[1].id != "evt-1" || !strings.Contains(frames[1].data, "\n") {
		t.Fatalf("unexpected frame 1: %+v", frames[1])
	}
	if frames[2].event != "plugin.notify" || frames[2].data != `{"id":"n2","title":"Done"}` {
		t.Fatalf("unexpected frame 2: %+v", frames[2])
	}
}

func TestNotificationDeduperBoundedLRU(t *testing.T) {
	deduper := newNotificationDeduper(2)
	if deduper.seen("") {
		t.Fatal("empty ID should never be treated as duplicate")
	}
	if deduper.seen("") {
		t.Fatal("empty ID should remain non-deduplicated")
	}
	if deduper.seen("a") {
		t.Fatal("first seen('a') should be false")
	}
	if deduper.seen("b") {
		t.Fatal("first seen('b') should be false")
	}
	if !deduper.seen("a") {
		t.Fatal("second seen('a') should be true and refresh LRU")
	}
	if deduper.seen("c") {
		t.Fatal("first seen('c') should be false")
	}
	if !deduper.seen("a") {
		t.Fatal("'a' should still be retained after LRU refresh")
	}
	if deduper.seen("b") {
		t.Fatal("'b' should have been evicted when 'c' was inserted")
	}

	var wg sync.WaitGroup
	for i := range 16 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			for j := range 20 {
				deduper.seen(fmt.Sprintf("item-%d-%d", idx, j))
			}
		}(i)
	}
	wg.Wait()
	if len(deduper.entries) > 2 {
		t.Fatalf("deduper exceeded capacity: %d", len(deduper.entries))
	}
}

func TestNotificationSubscriberHandlesFramesAndMalformedData(t *testing.T) {
	var shown []notificationOptions
	sub := &notificationSubscriber{
		deduper: newNotificationDeduper(16),
		show: func(opts notificationOptions) error {
			shown = append(shown, opts)
			return nil
		},
	}

	sub.handleFrame(sseFrame{event: "plugin.snapshotChanged", data: `{"id":"ignored","title":"Nope"}`})
	sub.handleFrame(sseFrame{event: "plugin.notify", data: `{not-json`})
	sub.handleFrame(sseFrame{event: "plugin.notify", data: `{"id":"empty-title","title":"   "}`})
	sub.handleFrame(sseFrame{event: "plugin.notify", data: `{"pluginId":"todo","id":"n1","title":"One","body":"B1","group":"todo"}`})
	sub.handleFrame(sseFrame{event: "plugin.notify", data: `{"pluginId":"todo","id":"n1","title":"One","body":"B1","group":"todo"}`})
	sub.handleFrame(sseFrame{event: "plugin.notify", data: `{"pluginId":"cal","id":"","title":"Two","body":"B2"}`})
	sub.handleFrame(sseFrame{event: "plugin.notify", data: `{"pluginId":"cal","id":"","title":"Three","body":"B3"}`})

	if len(shown) != 3 {
		t.Fatalf("got %d notifications, want 3: %+v", len(shown), shown)
	}
	if shown[0].ID != "n1" || shown[0].Title != "One" || shown[0].Body != "B1" || shown[0].Group != "todo" {
		t.Fatalf("unexpected notification 0: %+v", shown[0])
	}
	if shown[1].Title != "Two" || shown[2].Title != "Three" {
		t.Fatalf("unexpected empty-ID notifications: %+v", shown[1:])
	}
}

func TestNotificationSubscriberTokenRefreshReconnectAndClosedWindowDelivery(t *testing.T) {
	var tokenCalls atomic.Int32
	var sseCalls atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/oauth/token":
			n := tokenCalls.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(w, `{"access_token":"token-%d","expires_in":3600}`, n)
		case pluginEventsPath:
			attempt := sseCalls.Add(1)
			auth := r.Header.Get("Authorization")
			switch attempt {
			case 1:
				if auth != "Bearer token-1" {
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				w.WriteHeader(http.StatusUnauthorized)
			case 2:
				if auth != "Bearer token-2" {
					w.WriteHeader(http.StatusUnauthorized)
					return
				}
				w.Header().Set("Content-Type", "text/event-stream")
				flusher, _ := w.(http.Flusher)
				_, _ = fmt.Fprint(w, "event: plugin.snapshotChanged\ndata: {}\n\n")
				_, _ = fmt.Fprint(w, "event: plugin.notify\ndata: {\"pluginId\":\"todo\",\"id\":\"n-1\",\"title\":\"Reminder\",\"body\":\"First\",\"group\":\"todo\"}\n\n")
				_, _ = fmt.Fprint(w, "event: plugin.notify\ndata: {\"pluginId\":\"todo\",\"id\":\"n-1\",\"title\":\"Reminder\",\"body\":\"Duplicate\",\"group\":\"todo\"}\n\n")
				if flusher != nil {
					flusher.Flush()
				}
			default:
				if auth != "Bearer token-2" {
					w.WriteHeader(http.StatusUnauthorized)
					return
				}
				w.Header().Set("Content-Type", "text/event-stream")
				flusher, _ := w.(http.Flusher)
				_, _ = fmt.Fprint(w, "event: plugin.notify\ndata: {\"pluginId\":\"calendar\",\"id\":\"n-2\",\"title\":\"Meeting\",\"body\":\"Second\",\"group\":\"calendar\"}\n\n")
				if flusher != nil {
					flusher.Flush()
				}
				<-r.Context().Done()
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	var (
		mu       sync.Mutex
		received []mygo.NotificationOptions
	)
	delivered := make(chan struct{}, 4)

	desktop := &Desktop{
		server: &backend{
			origin: srv.URL,
			secret: "test-secret",
			name:   "Desktop Test",
		},
		window: nil,
		notifyShow: func(opts mygo.NotificationOptions) error {
			mu.Lock()
			received = append(received, opts)
			mu.Unlock()
			delivered <- struct{}{}
			return nil
		},
	}

	sub := newNotificationSubscriber(desktop)
	sub.initialBackoff = 10 * time.Millisecond
	sub.maxBackoff = 40 * time.Millisecond

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		sub.run(ctx)
	}()

	for range 2 {
		select {
		case <-delivered:
		case <-time.After(3 * time.Second):
			cancel()
			t.Fatal("timed out waiting for plugin notifications")
		}
	}

	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("notification subscriber did not stop on context cancellation")
	}

	if got := tokenCalls.Load(); got != 2 {
		t.Fatalf("token exchange count = %d, want 2 after 401 refresh", got)
	}
	if got := sseCalls.Load(); got < 3 {
		t.Fatalf("SSE attempt count = %d, want >= 3", got)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(received) != 2 {
		t.Fatalf("received %d notifications, want 2: %+v", len(received), received)
	}
	if received[0].ID != "n-1" || received[0].Title != "Reminder" || received[0].Body != "First" || received[0].Group != "todo" {
		t.Fatalf("unexpected first notification: %+v", received[0])
	}
	if received[1].ID != "n-2" || received[1].Title != "Meeting" || received[1].Body != "Second" || received[1].Group != "calendar" {
		t.Fatalf("unexpected second notification: %+v", received[1])
	}
}

func TestNotificationSubscriberExponentialBackoff(t *testing.T) {
	var (
		mu         sync.Mutex
		timestamps []time.Time
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		timestamps = append(timestamps, time.Now())
		count := len(timestamps)
		mu.Unlock()
		if count <= 3 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		<-r.Context().Done()
	}))
	defer srv.Close()

	sub := &notificationSubscriber{
		origin: srv.URL,
		tokenSource: func(context.Context) (string, error) {
			return "static-token", nil
		},
		deduper:        newNotificationDeduper(8),
		initialBackoff: 20 * time.Millisecond,
		maxBackoff:     80 * time.Millisecond,
	}

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		sub.run(ctx)
	}()

	deadline := time.Now().Add(3 * time.Second)
	for {
		mu.Lock()
		count := len(timestamps)
		mu.Unlock()
		if count >= 4 {
			break
		}
		if time.Now().After(deadline) {
			cancel()
			t.Fatalf("timed out waiting for backoff attempts, got %d", count)
		}
		time.Sleep(5 * time.Millisecond)
	}

	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("subscriber did not exit on cancel")
	}

	mu.Lock()
	defer mu.Unlock()
	gap1 := timestamps[1].Sub(timestamps[0])
	gap2 := timestamps[2].Sub(timestamps[1])
	gap3 := timestamps[3].Sub(timestamps[2])
	if gap1 < 15*time.Millisecond || gap2 < 30*time.Millisecond || gap3 < 60*time.Millisecond {
		t.Fatalf("expected exponential backoff gaps (>=15ms, >=30ms, >=60ms), got %v, %v, %v", gap1, gap2, gap3)
	}
}

func TestDesktopNotificationSubscriberStartAndImmediateWaitNoRace(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/oauth/token":
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprint(w, `{"access_token":"tok","expires_in":3600}`)
		case pluginEventsPath:
			w.Header().Set("Content-Type", "text/event-stream")
			<-r.Context().Done()
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	for range 25 {
		ctx, cancel := context.WithCancel(context.Background())
		desktop := &Desktop{
			server: &backend{
				origin: srv.URL,
				secret: "secret",
				name:   "Desktop Test",
			},
		}
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			desktop.startNotificationSubscriber(ctx)
		}()
		go func() {
			defer wg.Done()
			cancel()
			desktop.waitNotifications()
		}()
		wg.Wait()
		desktop.startNotificationSubscriber(context.Background())
		desktop.waitNotifications()
	}
}
