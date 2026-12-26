package uplink

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
)

const (
	uplinkSendBuffer         = 512
	uplinkWriteWait          = 10 * time.Second
	MaxMCPPayloadBytes       = 4 * 1024 * 1024
	DefaultMCPRequestTimeout = 150 * time.Second
)

var (
	// ErrUplinkOffline indicates the outbound /ws/node tunnel is not connected.
	ErrUplinkOffline = errors.New("hub uplink offline")
	// ErrMCPPayloadTooLarge indicates an MCP request or frame exceeded the 4MiB limit.
	ErrMCPPayloadTooLarge = errors.New("mcp payload exceeds 4MiB limit")
)

// CommandHandler decouples internal/uplink from internal/runtime to prevent circular imports.
type CommandHandler interface {
	NodeInfo() domain.NodeInfo
	ListBots() []domain.NodeBotView
	GetBot(botID string) (domain.NodeBotView, error)
	CreateBot(req domain.CreateBotRequest) (domain.NodeBotView, error)
	UpdateBot(ctx context.Context, botID string, req domain.UpdateBotRequest) (domain.NodeBotView, error)
	DeleteBot(ctx context.Context, botID string) error
	StartBot(ctx context.Context, botID string) (domain.NodeBotView, error)
	StopBot(ctx context.Context, botID string) (domain.NodeBotView, error)
	RestartBot(ctx context.Context, botID string) (domain.NodeBotView, error)
	InterruptBot(ctx context.Context, botID string) (bool, error)
	GetMessages(botID string, limit int) ([]domain.NodeChatMessage, error)
	EnqueuePrompt(botID string, text string) (string, error)
	QueryLogs(limit int, botID string, level string) []domain.NodeLogEntry
	InspectChanges(ctx context.Context, botID string, req domain.InspectChangesRequest) (domain.InspectChangesResult, error)
	ListFiles(ctx context.Context, botID string, path string, maxDepth int) (domain.ListFilesResult, error)
	ReadFile(ctx context.Context, botID string, path string, startLine int, endLine int) (domain.ReadFileResult, error)
	GrepFiles(ctx context.Context, botID string, query string, path string, maxResults int) (domain.GrepFilesResult, error)
	GitSync(ctx context.Context, botID string, req domain.GitSyncRequest) (domain.GitSyncResult, error)
	GitPushBranch(ctx context.Context, botID string, req domain.GitPushBranchRequest) (domain.GitPushBranchResult, error)
	SubscribeNode(fn func(domain.NodeEvent)) func()
	SubscribeBot(botID string, fn func(domain.BotStreamEvent)) func()
}

type incomingFrame struct {
	Type       string          `json:"type"`
	ReqID      string          `json:"reqId,omitempty"`
	Method     string          `json:"method,omitempty"`
	Params     json.RawMessage `json:"params,omitempty"`
	BotID      string          `json:"botId,omitempty"`
	PairingID  string          `json:"pairingId,omitempty"`
	HubVersion string          `json:"hubVersion,omitempty"`
	Status     int             `json:"status,omitempty"`
	Body       json.RawMessage `json:"body,omitempty"`
	TS         string          `json:"ts,omitempty"`
}

type mcpResponseResult struct {
	status int
	body   json.RawMessage
	err    error
}

type rpcErrorBody struct {
	Code    domain.ErrorCode `json:"code"`
	Message string           `json:"message"`
}

type rpcResponseFrame struct {
	Type  string        `json:"type"`
	ReqID string        `json:"reqId"`
	OK    bool          `json:"ok"`
	Data  any           `json:"data,omitempty"`
	Error *rpcErrorBody `json:"error,omitempty"`
}

type outboundNodeEvent struct {
	Type  string               `json:"type"`
	TS    string               `json:"ts"`
	BotID string               `json:"botId,omitempty"`
	Bot   *domain.NodeBotView  `json:"bot,omitempty"`
	Bots  []domain.NodeBotView `json:"bots,omitempty"`
	Name  string               `json:"name,omitempty"`
}

// uplinkSession owns the serialized write loop and all active subscriptions for a single WS connection.
type uplinkSession struct {
	conn       *websocket.Conn
	handler    CommandHandler
	logFn      func(domain.LogLevel, string)
	onDrop     func()
	onPong     func()
	sendCh     chan []byte
	writeErrCh chan error
	writeDone  chan struct{}
	rpcWG      sync.WaitGroup

	mu         sync.Mutex
	closed     bool
	unsubNode  func()
	botSubs    map[string]func()
	pendingMCP map[string]chan mcpResponseResult
}

func newUplinkSession(conn *websocket.Conn, handler CommandHandler, logFn func(domain.LogLevel, string), onDrop func(), onPong func()) *uplinkSession {
	return &uplinkSession{
		conn:       conn,
		handler:    handler,
		logFn:      logFn,
		onDrop:     onDrop,
		onPong:     onPong,
		sendCh:     make(chan []byte, uplinkSendBuffer),
		writeErrCh: make(chan error, 1),
		writeDone:  make(chan struct{}),
		botSubs:    make(map[string]func()),
		pendingMCP: make(map[string]chan mcpResponseResult),
	}
}

func (s *uplinkSession) startWriter(ctx context.Context) {
	go func() {
		defer close(s.writeDone)
		for {
			select {
			case <-ctx.Done():
				return
			case raw, ok := <-s.sendCh:
				if !ok {
					return
				}
				wCtx, cancel := context.WithTimeout(ctx, uplinkWriteWait)
				err := s.conn.Write(wCtx, websocket.MessageText, raw)
				cancel()
				if err != nil {
					select {
					case s.writeErrCh <- err:
					default:
					}
					return
				}
			}
		}
	}()
}

// enqueue serializes outbound JSON text frames into the single writer goroutine.
func (s *uplinkSession) enqueue(frame any) bool {
	raw, err := json.Marshal(frame)
	if err != nil {
		return false
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return false
	}
	select {
	case s.sendCh <- raw:
		s.mu.Unlock()
		return true
	default:
		s.mu.Unlock()
		if s.onDrop != nil {
			s.onDrop()
		}
		return false
	}
}

func (s *uplinkSession) attachNodeSubscription() {
	if s.handler == nil {
		return
	}
	unsub := s.handler.SubscribeNode(func(ev domain.NodeEvent) {
		switch ev.Type {
		case "log_entry":
			// Never flood WAN uplink with high-frequency log entries; logs are queried via get_logs RPC.
			return
		case "bot_updated":
			s.enqueue(map[string]any{
				"type": "node_event",
				"event": outboundNodeEvent{
					Type:  "bot_updated",
					TS:    ev.TS,
					BotID: ev.BotID,
					Bot:   ev.Bot,
				},
			})
		case "node_updated":
			bots := s.handler.ListBots()
			if bots == nil {
				bots = []domain.NodeBotView{}
			}
			info := s.handler.NodeInfo()
			s.enqueue(map[string]any{
				"type": "node_event",
				"event": outboundNodeEvent{
					Type:  "node_updated",
					TS:    ev.TS,
					BotID: ev.BotID,
					Bots:  bots,
					Name:  info.Name,
				},
			})
		}
	})

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		unsub()
		return
	}
	s.unsubNode = unsub
	s.mu.Unlock()
}

func (s *uplinkSession) cleanup() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	unsubNode := s.unsubNode
	s.unsubNode = nil
	botSubs := s.botSubs
	s.botSubs = nil
	pendingMCP := s.pendingMCP
	s.pendingMCP = nil
	close(s.sendCh)
	s.mu.Unlock()

	if unsubNode != nil {
		unsubNode()
	}
	for _, unsub := range botSubs {
		if unsub != nil {
			unsub()
		}
	}
	for _, ch := range pendingMCP {
		select {
		case ch <- mcpResponseResult{err: ErrUplinkOffline}:
		default:
		}
	}
}

func newMCPReqID() string {
	var b [4]byte
	_, _ = rand.Read(b[:])
	return fmt.Sprintf("mcp-%d-%s", time.Now().UnixMilli(), hex.EncodeToString(b[:]))
}

func (s *uplinkSession) sendMCPRequest(ctx context.Context, botID string, method string, body json.RawMessage) (int, json.RawMessage, error) {
	upperMethod := strings.ToUpper(strings.TrimSpace(method))
	if upperMethod != http.MethodPost && upperMethod != http.MethodDelete {
		return http.StatusMethodNotAllowed, nil, fmt.Errorf("unsupported mcp method: %s", method)
	}
	if len(body) > MaxMCPPayloadBytes {
		return http.StatusRequestEntityTooLarge, nil, ErrMCPPayloadTooLarge
	}

	reqID := newMCPReqID()
	frame := map[string]any{
		"type":   "mcp_request",
		"reqId":  reqID,
		"botId":  strings.TrimSpace(botID),
		"method": upperMethod,
	}
	trimmedBody := bytes.TrimSpace(body)
	if len(trimmedBody) > 0 {
		frame["body"] = json.RawMessage(trimmedBody)
	}

	rawFrame, err := json.Marshal(frame)
	if err != nil {
		return 0, nil, fmt.Errorf("marshal mcp_request: %w", err)
	}
	if len(rawFrame) > MaxMCPPayloadBytes+64*1024 {
		return http.StatusRequestEntityTooLarge, nil, ErrMCPPayloadTooLarge
	}

	respCh := make(chan mcpResponseResult, 1)

	s.mu.Lock()
	if s.closed || s.pendingMCP == nil {
		s.mu.Unlock()
		return 0, nil, ErrUplinkOffline
	}
	s.pendingMCP[reqID] = respCh
	select {
	case s.sendCh <- rawFrame:
		s.mu.Unlock()
	default:
		delete(s.pendingMCP, reqID)
		s.mu.Unlock()
		return 0, nil, errors.New("uplink send queue full")
	}

	defer func() {
		s.mu.Lock()
		if s.pendingMCP != nil {
			delete(s.pendingMCP, reqID)
		}
		s.mu.Unlock()
	}()

	reqCtx, cancel := context.WithTimeout(ctx, DefaultMCPRequestTimeout)
	defer cancel()

	select {
	case res := <-respCh:
		return res.status, res.body, res.err
	case <-reqCtx.Done():
		return 0, nil, reqCtx.Err()
	}
}

func (s *uplinkSession) handleFrame(ctx context.Context, raw []byte) {
	var frame incomingFrame
	if err := json.Unmarshal(raw, &frame); err != nil {
		return
	}

	switch frame.Type {
	case "hub_welcome":
		if s.logFn != nil {
			s.logFn(domain.LogInfo, fmt.Sprintf("hub welcome received (pairingId=%s, hubVersion=%s)", frame.PairingID, frame.HubVersion))
		}

	case "ping":
		s.enqueue(map[string]any{
			"type": "pong",
			"ts":   time.Now().UTC().Format(time.RFC3339Nano),
		})

	case "pong":
		if s.onPong != nil {
			s.onPong()
		}

	case "sub_bot":
		s.handleSubBot(strings.TrimSpace(frame.BotID))

	case "unsub_bot":
		s.handleUnsubBot(strings.TrimSpace(frame.BotID))

	case "rpc_request":
		reqID := strings.TrimSpace(frame.ReqID)
		if reqID == "" {
			return
		}
		s.rpcWG.Add(1)
		go func(f incomingFrame) {
			defer s.rpcWG.Done()
			s.handleRPC(ctx, f)
		}(frame)

	case "mcp_response":
		reqID := strings.TrimSpace(frame.ReqID)
		if reqID == "" {
			return
		}
		s.mu.Lock()
		ch, ok := s.pendingMCP[reqID]
		if ok {
			delete(s.pendingMCP, reqID)
		}
		s.mu.Unlock()
		if ok {
			status := frame.Status
			if status <= 0 {
				status = http.StatusOK
			}
			var bodyCopy json.RawMessage
			trimmed := bytes.TrimSpace(frame.Body)
			if len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
				bodyCopy = append(json.RawMessage(nil), trimmed...)
			}
			ch <- mcpResponseResult{status: status, body: bodyCopy}
		}
	}
}

func (s *uplinkSession) handleSubBot(botID string) {
	if botID == "" {
		return
	}
	if s.handler == nil {
		s.enqueue(map[string]any{
			"type":  "bot_event",
			"botId": botID,
			"event": domain.BotStreamEvent{
				Type:    "error",
				Message: "command handler not configured",
				TS:      time.Now().UTC().Format(time.RFC3339Nano),
			},
		})
		return
	}

	view, err := s.handler.GetBot(botID)
	if err != nil {
		s.enqueue(map[string]any{
			"type":  "bot_event",
			"botId": botID,
			"event": domain.BotStreamEvent{
				Type:    "error",
				Message: err.Error(),
				TS:      time.Now().UTC().Format(time.RFC3339Nano),
			},
		})
		return
	}

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	_, alreadySub := s.botSubs[botID]
	s.mu.Unlock()

	if !alreadySub {
		unsub := s.handler.SubscribeBot(botID, func(ev domain.BotStreamEvent) {
			s.enqueue(map[string]any{
				"type":  "bot_event",
				"botId": botID,
				"event": ev,
			})
		})
		s.mu.Lock()
		if s.closed {
			s.mu.Unlock()
			unsub()
			return
		}
		if _, exists := s.botSubs[botID]; exists {
			s.mu.Unlock()
			unsub()
		} else {
			s.botSubs[botID] = unsub
			s.mu.Unlock()
		}
	}

	active := view.Runtime.ActiveTurns
	s.enqueue(map[string]any{
		"type":  "bot_event",
		"botId": botID,
		"event": domain.BotStreamEvent{
			Type:        "connected",
			Status:      string(view.Runtime.Status),
			ActiveTurns: &active,
			TS:          time.Now().UTC().Format(time.RFC3339Nano),
		},
	})
}

func (s *uplinkSession) handleUnsubBot(botID string) {
	s.mu.Lock()
	if s.closed || s.botSubs == nil {
		s.mu.Unlock()
		return
	}
	var toCancel []func()
	if botID == "" {
		for id, unsub := range s.botSubs {
			toCancel = append(toCancel, unsub)
			delete(s.botSubs, id)
		}
	} else if unsub, ok := s.botSubs[botID]; ok {
		toCancel = append(toCancel, unsub)
		delete(s.botSubs, botID)
	}
	s.mu.Unlock()

	for _, unsub := range toCancel {
		if unsub != nil {
			unsub()
		}
	}
}

func (s *uplinkSession) handleRPC(ctx context.Context, frame incomingFrame) {
	if s.handler == nil {
		s.sendRPCError(frame.ReqID, domain.InternalError("command handler not configured", nil))
		return
	}

	data, err := s.dispatchRPC(ctx, frame.Method, frame.Params)
	if err != nil {
		s.sendRPCError(frame.ReqID, err)
		return
	}
	s.enqueue(rpcResponseFrame{
		Type:  "rpc_response",
		ReqID: frame.ReqID,
		OK:    true,
		Data:  data,
	})
}

func (s *uplinkSession) sendRPCError(reqID string, err error) {
	errBody := &rpcErrorBody{
		Code:    domain.ErrInternal,
		Message: err.Error(),
	}
	var appErr *domain.AppError
	if errors.As(err, &appErr) {
		errBody.Code = appErr.Code
		errBody.Message = appErr.Message
	}
	s.enqueue(rpcResponseFrame{
		Type:  "rpc_response",
		ReqID: reqID,
		OK:    false,
		Error: errBody,
	})
}

func decodeRPCParams(raw json.RawMessage, dst any) error {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return nil
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		return domain.ValidationError("invalid rpc params", map[string]any{"reason": err.Error()})
	}
	return nil
}

func requireBotID(botID string) (string, error) {
	trimmed := strings.TrimSpace(botID)
	if trimmed == "" {
		return "", domain.ValidationError("botId is required", map[string]any{"field": "botId"})
	}
	return trimmed, nil
}

func (s *uplinkSession) dispatchRPC(ctx context.Context, method string, params json.RawMessage) (any, error) {
	switch method {
	case "get_info":
		return s.handler.NodeInfo(), nil

	case "list_bots":
		bots := s.handler.ListBots()
		if bots == nil {
			bots = []domain.NodeBotView{}
		}
		return map[string]any{"bots": bots}, nil

	case "create_bot":
		var req domain.CreateBotRequest
		if err := decodeRPCParams(params, &req); err != nil {
			return nil, err
		}
		return s.handler.CreateBot(req)

	case "update_bot":
		var p struct {
			BotID string `json:"botId"`
			domain.UpdateBotRequest
		}
		if err := decodeRPCParams(params, &p); err != nil {
			return nil, err
		}
		botID, err := requireBotID(p.BotID)
		if err != nil {
			return nil, err
		}
		return s.handler.UpdateBot(ctx, botID, p.UpdateBotRequest)

	case "delete_bot":
		var p struct {
			BotID string `json:"botId"`
		}
		if err := decodeRPCParams(params, &p); err != nil {
			return nil, err
		}
		botID, err := requireBotID(p.BotID)
		if err != nil {
			return nil, err
		}
		if err := s.handler.DeleteBot(ctx, botID); err != nil {
			return nil, err
		}
		return map[string]any{"deleted": true, "id": botID}, nil

	case "start_bot":
		var p struct {
			BotID string `json:"botId"`
		}
		if err := decodeRPCParams(params, &p); err != nil {
			return nil, err
		}
		botID, err := requireBotID(p.BotID)
		if err != nil {
			return nil, err
		}
		return s.handler.StartBot(ctx, botID)

	case "stop_bot":
		var p struct {
			BotID string `json:"botId"`
		}
		if err := decodeRPCParams(params, &p); err != nil {
			return nil, err
		}
		botID, err := requireBotID(p.BotID)
		if err != nil {
			return nil, err
		}
		return s.handler.StopBot(ctx, botID)

	case "restart_bot":
		var p struct {
			BotID string `json:"botId"`
		}
		if err := decodeRPCParams(params, &p); err != nil {
			return nil, err
		}
		botID, err := requireBotID(p.BotID)
		if err != nil {
			return nil, err
		}
		return s.handler.RestartBot(ctx, botID)

	case "interrupt_bot":
		var p struct {
			BotID string `json:"botId"`
		}
		if err := decodeRPCParams(params, &p); err != nil {
			return nil, err
		}
		botID, err := requireBotID(p.BotID)
		if err != nil {
			return nil, err
		}
		interrupted, err := s.handler.InterruptBot(ctx, botID)
		if err != nil {
			return nil, err
		}
		return map[string]any{"interrupted": interrupted}, nil

	case "get_messages":
		var p struct {
			BotID string `json:"botId"`
			Limit int    `json:"limit"`
		}
		if err := decodeRPCParams(params, &p); err != nil {
			return nil, err
		}
		botID, err := requireBotID(p.BotID)
		if err != nil {
			return nil, err
		}
		limit := p.Limit
		if limit <= 0 {
			limit = 100
		}
		msgs, err := s.handler.GetMessages(botID, limit)
		if err != nil {
			return nil, err
		}
		if msgs == nil {
			msgs = []domain.NodeChatMessage{}
		}
		return map[string]any{"botId": botID, "messages": msgs}, nil

	case "send_prompt":
		var p struct {
			BotID string `json:"botId"`
			Text  string `json:"text"`
		}
		if err := decodeRPCParams(params, &p); err != nil {
			return nil, err
		}
		botID, err := requireBotID(p.BotID)
		if err != nil {
			return nil, err
		}
		turnID, err := s.handler.EnqueuePrompt(botID, p.Text)
		if err != nil {
			return nil, err
		}
		return map[string]any{"turnId": turnID, "botId": botID, "accepted": true}, nil

	case "get_logs":
		var p struct {
			Limit int    `json:"limit"`
			BotID string `json:"botId"`
			Level string `json:"level"`
		}
		if err := decodeRPCParams(params, &p); err != nil {
			return nil, err
		}
		limit := p.Limit
		if limit <= 0 {
			limit = 200
		}
		entries := s.handler.QueryLogs(limit, p.BotID, p.Level)
		if entries == nil {
			entries = []domain.NodeLogEntry{}
		}
		return map[string]any{"entries": entries}, nil

	case "inspect_changes":
		var p struct {
			BotID           string `json:"botId"`
			Path            string `json:"path"`
			RefreshBaseline bool   `json:"refreshBaseline"`
		}
		if err := decodeRPCParams(params, &p); err != nil {
			return nil, err
		}
		botID, err := requireBotID(p.BotID)
		if err != nil {
			return nil, err
		}
		return s.handler.InspectChanges(ctx, botID, domain.InspectChangesRequest{
			Path:            p.Path,
			RefreshBaseline: p.RefreshBaseline,
		})

	case "list_files":
		var p struct {
			BotID    string `json:"botId"`
			Path     string `json:"path"`
			MaxDepth int    `json:"maxDepth"`
		}
		if err := decodeRPCParams(params, &p); err != nil {
			return nil, err
		}
		botID, err := requireBotID(p.BotID)
		if err != nil {
			return nil, err
		}
		return s.handler.ListFiles(ctx, botID, p.Path, p.MaxDepth)

	case "read_file":
		var p struct {
			BotID     string `json:"botId"`
			Path      string `json:"path"`
			StartLine int    `json:"startLine"`
			EndLine   int    `json:"endLine"`
		}
		if err := decodeRPCParams(params, &p); err != nil {
			return nil, err
		}
		botID, err := requireBotID(p.BotID)
		if err != nil {
			return nil, err
		}
		return s.handler.ReadFile(ctx, botID, p.Path, p.StartLine, p.EndLine)

	case "grep_files":
		var p struct {
			BotID      string `json:"botId"`
			Query      string `json:"query"`
			Path       string `json:"path"`
			MaxResults int    `json:"maxResults"`
		}
		if err := decodeRPCParams(params, &p); err != nil {
			return nil, err
		}
		botID, err := requireBotID(p.BotID)
		if err != nil {
			return nil, err
		}
		return s.handler.GrepFiles(ctx, botID, p.Query, p.Path, p.MaxResults)

	case "git_sync":
		var p struct {
			BotID string `json:"botId"`
			domain.GitSyncRequest
		}
		if err := decodeRPCParams(params, &p); err != nil {
			return nil, err
		}
		botID, err := requireBotID(p.BotID)
		if err != nil {
			return nil, err
		}
		return s.handler.GitSync(ctx, botID, p.GitSyncRequest)

	case "git_push_branch":
		var p struct {
			BotID string `json:"botId"`
			domain.GitPushBranchRequest
		}
		if err := decodeRPCParams(params, &p); err != nil {
			return nil, err
		}
		botID, err := requireBotID(p.BotID)
		if err != nil {
			return nil, err
		}
		return s.handler.GitPushBranch(ctx, botID, p.GitPushBranchRequest)

	default:
		return nil, domain.ValidationError(fmt.Sprintf("unsupported rpc method: %s", method), map[string]any{"field": "method"})
	}
}
