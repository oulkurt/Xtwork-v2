package main

import (
	"context"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

type eventKitDriver interface {
	Supported() bool
	Command(action, entity, payloadJSON string) ([]byte, error)
	OpenPrivacySettings(entity string) bool
	SubscribeChanges(onChange func()) error
	Close()
}

type eventKitBridge struct {
	origin string
	token  string
	driver eventKitDriver

	server   *http.Server
	listener net.Listener

	mu          sync.RWMutex
	backend     *backend
	stopped     bool
	subscribed  bool
	subscribeWg sync.WaitGroup

	notifyCh chan struct{}
	cancel   context.CancelFunc
	done     chan struct{}
	stopOnce sync.Once
}

type eventKitCommandRequest struct {
	Action  string          `json:"action"`
	Entity  string          `json:"entity"`
	Payload json.RawMessage `json:"payload"`
}

type eventKitPrivacyRequest struct {
	Entity string `json:"entity"`
}

func startEventKitBridge(parent context.Context, driver eventKitDriver) (*eventKitBridge, error) {
	if driver == nil || !driver.Supported() {
		return nil, nil
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("listen eventkit bridge: %w", err)
	}
	token := hex.EncodeToString(randBytes(32))
	ctx, cancel := context.WithCancel(parent)
	bridge := &eventKitBridge{
		origin:   "http://" + listener.Addr().String(),
		token:    token,
		driver:   driver,
		listener: listener,
		notifyCh: make(chan struct{}, 1),
		cancel:   cancel,
		done:     make(chan struct{}),
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/eventkit/command", bridge.handleCommand)
	mux.HandleFunc("/eventkit/open-privacy-settings", bridge.handleOpenPrivacySettings)

	bridge.server = &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
	}

	go func() {
		_ = bridge.server.Serve(listener)
	}()
	go bridge.forwardChangesLoop(ctx)

	return bridge, nil
}

func (b *eventKitBridge) attachBackend(srv *backend) {
	if b == nil {
		return
	}
	b.mu.Lock()
	if b.stopped {
		b.mu.Unlock()
		return
	}
	b.backend = srv
	shouldSubscribe := !b.subscribed
	if shouldSubscribe {
		b.subscribed = true
		b.subscribeWg.Add(1)
	}
	b.mu.Unlock()
	if shouldSubscribe {
		go func() {
			defer b.subscribeWg.Done()
			b.mu.RLock()
			stopped := b.stopped
			b.mu.RUnlock()
			if stopped {
				return
			}
			_ = b.driver.SubscribeChanges(func() {
				select {
				case b.notifyCh <- struct{}{}:
				default:
				}
			})
		}()
	}
}

func (b *eventKitBridge) stop() {
	if b == nil {
		return
	}
	b.stopOnce.Do(func() {
		b.mu.Lock()
		b.stopped = true
		b.mu.Unlock()
		if closer, ok := b.driver.(interface{ beginClose() }); ok {
			closer.beginClose()
		}
		b.cancel()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = b.server.Shutdown(shutdownCtx)
		b.subscribeWg.Wait()
		<-b.done
		b.driver.Close()
	})
}

func (b *eventKitBridge) authorized(r *http.Request) bool {
	header := strings.TrimSpace(r.Header.Get("Authorization"))
	if !strings.HasPrefix(header, "Bearer ") {
		return false
	}
	provided := strings.TrimSpace(strings.TrimPrefix(header, "Bearer "))
	return len(provided) == len(b.token) && subtle.ConstantTimeCompare([]byte(provided), []byte(b.token)) == 1
}

func (b *eventKitBridge) handleCommand(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	var req eventKitCommandRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4*1024*1024)).Decode(&req); err != nil {
		writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid request body"})
		return
	}
	if req.Action == "" || (req.Entity != "calendar" && req.Entity != "reminder") {
		writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid action or entity"})
		return
	}
	payloadJSON := "{}"
	if len(req.Payload) > 0 {
		payloadJSON = string(req.Payload)
	}
	raw, err := b.driver.Command(req.Action, req.Entity, payloadJSON)
	if err != nil {
		writeBridgeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(raw)
}

func (b *eventKitBridge) handleOpenPrivacySettings(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	var req eventKitPrivacyRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64*1024)).Decode(&req); err != nil {
		writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid request body"})
		return
	}
	if req.Entity != "calendar" && req.Entity != "reminder" {
		writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid entity"})
		return
	}
	opened := b.driver.OpenPrivacySettings(req.Entity)
	writeBridgeJSON(w, http.StatusOK, map[string]any{"ok": true, "result": map[string]any{"opened": opened}})
}

func (b *eventKitBridge) forwardChangesLoop(ctx context.Context) {
	defer close(b.done)
	for {
		select {
		case <-ctx.Done():
			return
		case <-b.notifyCh:
			b.notifyBackendChanged(ctx)
		}
	}
}

func (b *eventKitBridge) notifyBackendChanged(ctx context.Context) {
	b.mu.RLock()
	srv := b.backend
	b.mu.RUnlock()
	if srv == nil {
		return
	}
	reqCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	token, err := srv.bearerToken(reqCtx)
	if err != nil {
		return
	}
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, srv.origin+"/api/xtwork/calendar/native/changed", strings.NewReader("{}"))
	if err != nil {
		return
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	res, err := backendHTTP.Do(req)
	if err != nil {
		return
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusUnauthorized {
		srv.invalidateToken(token)
	}
}

func writeBridgeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
