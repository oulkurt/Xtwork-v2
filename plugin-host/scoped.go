package main

import (
	"context"
	"encoding/json"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/oulkurt/Xtwork-v2/plugin-host/internal/plugins"
	"github.com/oulkurt/Xtwork-v2/plugin-host/internal/protocol"
)

type brokerRequest struct {
	BrokerID  int64            `json:"brokerId"`
	Operation string           `json:"operation"`
	PluginID  string           `json:"pluginId"`
	Origins   []string         `json:"origins,omitempty"`
	Channel   *plugins.Channel `json:"channel,omitempty"`
	Input     json.RawMessage  `json:"input"`
}

type brokerReply struct {
	BrokerID int64           `json:"brokerId"`
	Result   json.RawMessage `json:"result"`
	Failure  string          `json:"failure"`
}

func (h *host) receiveBrokerReply(reply brokerReply) {
	h.writeMu.Lock()
	pending := h.brokerPending[reply.BrokerID]
	delete(h.brokerPending, reply.BrokerID)
	h.writeMu.Unlock()
	if pending != nil {
		pending <- reply
	}
}

func (h *host) abandonBrokerCalls() {
	h.writeMu.Lock()
	h.brokerClosed = true
	pending := h.brokerPending
	h.brokerPending = make(map[int64]chan brokerReply)
	h.writeMu.Unlock()
	for _, reply := range pending {
		reply <- brokerReply{Failure: "broker_unavailable"}
	}
}

func (h *host) brokerCall(ctx context.Context, req brokerRequest) (json.RawMessage, *protocol.Error) {
	h.writeMu.Lock()
	writer := h.writer
	if writer == nil || h.brokerClosed {
		h.writeMu.Unlock()
		return nil, failure(protocol.CodeInternalError, "broker_unavailable")
	}
	h.brokerSeq++
	req.BrokerID = h.brokerSeq
	pending := make(chan brokerReply, 1)
	h.brokerPending[req.BrokerID] = pending
	h.writeMu.Unlock()
	defer func() {
		h.writeMu.Lock()
		delete(h.brokerPending, req.BrokerID)
		h.writeMu.Unlock()
	}()
	ctx, cancel := context.WithTimeout(ctx, 28*time.Second)
	defer cancel()
	data, err := json.Marshal(req)
	if err != nil || writer.WriteFrame(ctx, data) != nil {
		return nil, failure(protocol.CodeInternalError, "broker_unavailable")
	}
	select {
	case <-ctx.Done():
		return nil, failure(protocol.CodeRequestCancelled, "broker_timeout")
	case reply := <-pending:
		switch reply.Failure {
		case "":
			if len(reply.Result) > 0 && len(reply.Result) <= protocol.PluginPayloadLimit {
				return reply.Result, nil
			}
		case "invalid_request":
			return nil, failure(protocol.CodeSchemaInvalid, reply.Failure)
		case "destination_denied":
			return nil, failure(protocol.CodeCapabilityDenied, reply.Failure)
		case "response_too_large":
			return nil, failure(protocol.CodeQuotaExceeded, reply.Failure)
		case "http_timeout":
			return nil, failure(protocol.CodeRequestCancelled, reply.Failure)
		case "http_failed", "channel_failed":
			return nil, failure(protocol.CodeInternalError, reply.Failure)
		}
		return nil, failure(protocol.CodeInternalError, "broker_failed")
	}
}

func (w *workerClient) scopedCall(ctx context.Context, kind string, call *protocol.CapabilityCallRequest) (json.RawMessage, *protocol.Error) {
	p := w.plugin
	scope := p.manifest.Permissions
	denied := wireError(protocol.CodeCapabilityDenied)
	if w.host == nil || scope == nil || p.load.API != 2 || kind == "" || !slices.Contains(p.load.Capabilities, call.Capability) {
		return nil, denied
	}
	if call.Capability == "services.call" {
		if call.Method != "call" || kind == "service" {
			return nil, denied
		}
		return w.callService(ctx, call)
	}
	req := brokerRequest{PluginID: p.load.PluginID}
	switch call.Capability {
	case "network.http":
		if call.Method != "request" {
			return nil, denied
		}
		req.Operation = "http.request"
	case "channels.write":
		if kind != "view" || scope.Channel == nil || (call.Method != "upsert" && call.Method != "exchange") {
			return nil, denied
		}
		req.Operation = "channels." + call.Method
		req.Channel = scope.Channel
	default:
		return nil, denied
	}
	args, ok := arguments(call.Params, 1, 1)
	if !ok || len(args[0]) > 64<<10 || args[0][0] != '{' {
		return nil, wireError(protocol.CodeSchemaInvalid)
	}
	req.Input = args[0]
	if req.Operation != "channels.upsert" {
		if !slices.Contains(p.load.Capabilities, "network.http") {
			return nil, denied
		}
		var input struct {
			URL string `json:"url"`
		}
		if json.Unmarshal(req.Input, &input) != nil || len(input.URL) > 4096 || strings.ContainsAny(input.URL, "\\#\r\n\t ") {
			return nil, wireError(protocol.CodeSchemaInvalid)
		}
		u, err := url.Parse(input.URL)
		if err != nil || u.User != nil || !slices.Contains(scope.HTTPOrigins, u.Scheme+"://"+u.Host) {
			return nil, failure(protocol.CodeCapabilityDenied, "destination_denied")
		}
		req.Origins = scope.HTTPOrigins
	}
	output, perr := w.host.brokerCall(ctx, req)
	w.host.audit.record(auditRecord{TS: w.host.now().UTC().Format(time.RFC3339Nano), PluginID: req.PluginID, Kind: "capability", Name: req.Operation, OK: perr == nil, Error: errorCodeOf(perr)})
	return output, perr
}

func (w *workerClient) callService(ctx context.Context, call *protocol.CapabilityCallRequest) (json.RawMessage, *protocol.Error) {
	args, ok := arguments(call.Params, 3, 3)
	if !ok || len(call.Params) > 32<<10 || args[2][0] != '{' {
		return nil, wireError(protocol.CodeSchemaInvalid)
	}
	target, okID := stringArg(args[0])
	method, okMethod := stringArg(args[1])
	caller := w.plugin.load.PluginID
	if !okID || !okMethod || target == caller || !slices.Contains(w.plugin.manifest.Permissions.Uses, plugins.Service{PluginID: target, Method: method}) {
		return nil, wireError(protocol.CodeCapabilityDenied)
	}
	h := w.host
	h.mu.Lock()
	provider := h.findFunctionalLocked(target)
	h.mu.Unlock()
	if provider == nil {
		return nil, wireError(protocol.CodePluginNotEnabled)
	}
	identity, _ := json.Marshal(map[string]string{"callerId": caller})
	out, perr := h.invokePluginWithCheck(ctx, provider, protocol.PluginInvokeRequest{Kind: "service", Name: method, Input: args[2], Context: identity}, false, func() *protocol.Error {
		scope := provider.manifest.Permissions
		if scope == nil || !slices.Contains(provider.load.Capabilities, "services.provide") || !slices.Contains(scope.Provides, plugins.Service{PluginID: caller, Method: method}) {
			return wireError(protocol.CodeCapabilityDenied)
		}
		return nil
	})
	if len(out) > 32<<10 {
		perr = wireError(protocol.CodeQuotaExceeded)
	}
	h.audit.record(auditRecord{TS: h.now().UTC().Format(time.RFC3339Nano), PluginID: caller, Kind: "service", Name: target + "." + method, OK: perr == nil, Error: errorCodeOf(perr)})
	if perr != nil {
		if perr.Code == protocol.CodeRequestCancelled {
			return nil, failure(perr.Code, "service_busy")
		}
		return nil, failure(perr.Code, "service_failed")
	}
	return out, nil
}
