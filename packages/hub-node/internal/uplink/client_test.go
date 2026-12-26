package uplink

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
)

// fakeCommandHandler is a race-safe in-memory CommandHandler for testing uplink RPCs & subscriptions.
type fakeCommandHandler struct {
	mu       sync.Mutex
	nodeName string
	bots     map[string]domain.NodeBotView
	messages map[string][]domain.NodeChatMessage
	logs     []domain.NodeLogEntry

	nextSubID uint64
	nodeSubs  map[uint64]func(domain.NodeEvent)
	botSubs   map[string]map[uint64]func(domain.BotStreamEvent)
}

func newFakeCommandHandler() *fakeCommandHandler {
	return &fakeCommandHandler{
		nodeName: "edge-node",
		bots:     make(map[string]domain.NodeBotView),
		messages: make(map[string][]domain.NodeChatMessage),
		logs: []domain.NodeLogEntry{
			{ID: "log-1", TS: "2026-12-26T00:00:00Z", Level: domain.LogInfo, Module: "runtime", BotID: "nbot-1", Message: "booted"},
			{ID: "log-2", TS: "2026-12-26T00:00:01Z", Level: domain.LogError, Module: "acp", BotID: "nbot-2", Message: "boom"},
		},
		nodeSubs: make(map[uint64]func(domain.NodeEvent)),
		botSubs:  make(map[string]map[uint64]func(domain.BotStreamEvent)),
	}
}

func (f *fakeCommandHandler) NodeInfo() domain.NodeInfo {
	f.mu.Lock()
	defer f.mu.Unlock()
	return domain.NodeInfo{
		NodeID:   "node-test-1",
		Name:     f.nodeName,
		Hostname: "edge-host",
		OS:       "darwin",
		Arch:     "arm64",
		Version:  "0.1.0-test",
		BotStats: domain.NodeBotStats{Total: len(f.bots)},
		DetectedFrameworks: []domain.DetectedFramework{
			{ID: domain.FrameworkAntigravity, Label: "Antigravity (ACP)", Command: "agy", Args: []string{"acp"}, Available: true},
		},
	}
}

func (f *fakeCommandHandler) ListBots() []domain.NodeBotView {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]domain.NodeBotView, 0, len(f.bots))
	for _, v := range f.bots {
		out = append(out, v)
	}
	return out
}

func (f *fakeCommandHandler) GetBot(botID string) (domain.NodeBotView, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	v, ok := f.bots[botID]
	if !ok {
		return domain.NodeBotView{}, domain.NotFoundError("bot not found: " + botID)
	}
	return v, nil
}

func (f *fakeCommandHandler) CreateBot(req domain.CreateBotRequest) (domain.NodeBotView, error) {
	if strings.TrimSpace(req.Name) == "" {
		return domain.NodeBotView{}, domain.ValidationError("name required", nil)
	}
	f.mu.Lock()
	id := fmt.Sprintf("nbot-%d", len(f.bots)+1)
	v := domain.NodeBotView{
		Bot: domain.NodeBotRecord{
			ID:         id,
			Name:       req.Name,
			Framework:  req.Framework,
			Command:    req.Command,
			WorkingDir: req.WorkingDir,
			Enabled:    true,
		},
		Runtime: domain.NodeBotRuntime{
			Status: domain.BotStatusStopped,
		},
	}
	f.bots[id] = v
	f.mu.Unlock()
	return v, nil
}

func (f *fakeCommandHandler) UpdateBot(_ context.Context, botID string, req domain.UpdateBotRequest) (domain.NodeBotView, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	v, ok := f.bots[botID]
	if !ok {
		return domain.NodeBotView{}, domain.NotFoundError("bot not found")
	}
	if req.Name != nil {
		v.Bot.Name = *req.Name
	}
	f.bots[botID] = v
	return v, nil
}

func (f *fakeCommandHandler) DeleteBot(_ context.Context, botID string) error {
	f.mu.Lock()
	if _, ok := f.bots[botID]; !ok {
		f.mu.Unlock()
		return domain.NotFoundError("bot not found")
	}
	delete(f.bots, botID)
	f.mu.Unlock()
	return nil
}

func (f *fakeCommandHandler) StartBot(_ context.Context, botID string) (domain.NodeBotView, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	v, ok := f.bots[botID]
	if !ok {
		return domain.NodeBotView{}, domain.NotFoundError("bot not found")
	}
	if v.Bot.Command == "fail-start" {
		return domain.NodeBotView{}, domain.BotStartError("spawn failed", errors.New("exit 1"))
	}
	v.Runtime.Status = domain.BotStatusRunning
	f.bots[botID] = v
	return v, nil
}

func (f *fakeCommandHandler) StopBot(_ context.Context, botID string) (domain.NodeBotView, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	v, ok := f.bots[botID]
	if !ok {
		return domain.NodeBotView{}, domain.NotFoundError("bot not found")
	}
	v.Runtime.Status = domain.BotStatusStopped
	f.bots[botID] = v
	return v, nil
}

func (f *fakeCommandHandler) RestartBot(_ context.Context, botID string) (domain.NodeBotView, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	v, ok := f.bots[botID]
	if !ok {
		return domain.NodeBotView{}, domain.NotFoundError("bot not found")
	}
	v.Runtime.Status = domain.BotStatusRunning
	f.bots[botID] = v
	return v, nil
}

func (f *fakeCommandHandler) InterruptBot(_ context.Context, botID string) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if _, ok := f.bots[botID]; !ok {
		return false, domain.NotFoundError("bot not found")
	}
	return true, nil
}

func (f *fakeCommandHandler) GetMessages(botID string, limit int) ([]domain.NodeChatMessage, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if _, ok := f.bots[botID]; !ok {
		return nil, domain.NotFoundError("bot not found")
	}
	msgs := append([]domain.NodeChatMessage(nil), f.messages[botID]...)
	if limit > 0 && len(msgs) > limit {
		msgs = msgs[len(msgs)-limit:]
	}
	return msgs, nil
}

func (f *fakeCommandHandler) EnqueuePrompt(botID string, text string) (string, error) {
	if strings.TrimSpace(text) == "" {
		return "", domain.ValidationError("text required", nil)
	}
	f.mu.Lock()
	if _, ok := f.bots[botID]; !ok {
		f.mu.Unlock()
		return "", domain.NotFoundError("bot not found")
	}
	f.messages[botID] = append(f.messages[botID], domain.NodeChatMessage{
		ID:    "msg-1",
		BotID: botID,
		Role:  "user",
		Text:  text,
	})
	f.mu.Unlock()
	return "turn-1", nil
}

func (f *fakeCommandHandler) QueryLogs(limit int, botID string, level string) []domain.NodeLogEntry {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]domain.NodeLogEntry, 0, len(f.logs))
	for _, e := range f.logs {
		if botID != "" && e.BotID != botID {
			continue
		}
		if level != "" && string(e.Level) != level {
			continue
		}
		out = append(out, e)
	}
	if limit > 0 && len(out) > limit {
		out = out[len(out)-limit:]
	}
	return out
}

func (f *fakeCommandHandler) InspectChanges(_ context.Context, botID string, req domain.InspectChangesRequest) (domain.InspectChangesResult, error) {
	if _, err := f.GetBot(botID); err != nil {
		return domain.InspectChangesResult{}, err
	}
	if req.Path == ".env" {
		return domain.InspectChangesResult{}, domain.ForbiddenError("sensitive file forbidden")
	}
	return domain.InspectChangesResult{
		BotID:      botID,
		Mode:       "git",
		GitEngine:  domain.GitEngineInfo{Mode: "builtin", SystemAvailable: true, Version: "go-git/v5"},
		Branch:     "main",
		Files:      []domain.ChangedFileEntry{{Path: "main.go", Status: "modified"}},
		TotalFiles: 1,
		Diff:       "--- a/main.go\n+++ b/main.go\n",
	}, nil
}

func (f *fakeCommandHandler) ListFiles(_ context.Context, botID string, relPath string, _ int) (domain.ListFilesResult, error) {
	if _, err := f.GetBot(botID); err != nil {
		return domain.ListFilesResult{}, err
	}
	return domain.ListFilesResult{
		BotID:   botID,
		Root:    relPath,
		Entries: []domain.FileEntry{{Path: "main.go", Name: "main.go", SizeBytes: 42}},
	}, nil
}

func (f *fakeCommandHandler) ReadFile(_ context.Context, botID string, relPath string, _, _ int) (domain.ReadFileResult, error) {
	if _, err := f.GetBot(botID); err != nil {
		return domain.ReadFileResult{}, err
	}
	if relPath == ".env" {
		return domain.ReadFileResult{}, domain.ForbiddenError("sensitive file forbidden")
	}
	return domain.ReadFileResult{
		BotID:      botID,
		Path:       relPath,
		Content:    "package main",
		TotalLines: 1,
		StartLine:  1,
		EndLine:    1,
	}, nil
}

func (f *fakeCommandHandler) GrepFiles(_ context.Context, botID string, query string, _ string, _ int) (domain.GrepFilesResult, error) {
	if _, err := f.GetBot(botID); err != nil {
		return domain.GrepFilesResult{}, err
	}
	return domain.GrepFilesResult{
		BotID:   botID,
		Query:   query,
		Matches: []domain.GrepMatch{{Path: "main.go", Line: 1, Text: "package main"}},
	}, nil
}

func (f *fakeCommandHandler) GitSync(_ context.Context, botID string, req domain.GitSyncRequest) (domain.GitSyncResult, error) {
	if _, err := f.GetBot(botID); err != nil {
		return domain.GitSyncResult{}, err
	}
	return domain.GitSyncResult{
		BotID:      botID,
		Engine:     "builtin",
		RemoteName: "hub-internal",
		Branch:     req.Branch,
		Synced:     true,
	}, nil
}

func (f *fakeCommandHandler) GitPushBranch(_ context.Context, botID string, req domain.GitPushBranchRequest) (domain.GitPushBranchResult, error) {
	if _, err := f.GetBot(botID); err != nil {
		return domain.GitPushBranchResult{}, err
	}
	branch := req.Branch
	if branch == "" {
		branch = "bot/" + botID
	}
	return domain.GitPushBranchResult{
		BotID:          botID,
		Engine:         "builtin",
		RemoteName:     "hub-internal",
		Branch:         branch,
		CommitHash:     "deadbeef",
		Pushed:         true,
		FilesCommitted: 1,
	}, nil
}

func (f *fakeCommandHandler) SubscribeNode(fn func(domain.NodeEvent)) func() {
	f.mu.Lock()
	f.nextSubID++
	id := f.nextSubID
	f.nodeSubs[id] = fn
	f.mu.Unlock()
	return func() {
		f.mu.Lock()
		delete(f.nodeSubs, id)
		f.mu.Unlock()
	}
}

func (f *fakeCommandHandler) SubscribeBot(botID string, fn func(domain.BotStreamEvent)) func() {
	f.mu.Lock()
	f.nextSubID++
	id := f.nextSubID
	if f.botSubs[botID] == nil {
		f.botSubs[botID] = make(map[uint64]func(domain.BotStreamEvent))
	}
	f.botSubs[botID][id] = fn
	f.mu.Unlock()
	return func() {
		f.mu.Lock()
		if subs := f.botSubs[botID]; subs != nil {
			delete(subs, id)
			if len(subs) == 0 {
				delete(f.botSubs, botID)
			}
		}
		f.mu.Unlock()
	}
}

func (f *fakeCommandHandler) emitNode(ev domain.NodeEvent) {
	f.mu.Lock()
	subs := make([]func(domain.NodeEvent), 0, len(f.nodeSubs))
	for _, fn := range f.nodeSubs {
		subs = append(subs, fn)
	}
	f.mu.Unlock()
	for _, fn := range subs {
		fn(ev)
	}
}

func (f *fakeCommandHandler) emitBot(botID string, ev domain.BotStreamEvent) {
	f.mu.Lock()
	var subs []func(domain.BotStreamEvent)
	for _, fn := range f.botSubs[botID] {
		subs = append(subs, fn)
	}
	f.mu.Unlock()
	for _, fn := range subs {
		fn(ev)
	}
}

func (f *fakeCommandHandler) subCounts() (nodeCount int, botCount int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, m := range f.botSubs {
		botCount += len(m)
	}
	return len(f.nodeSubs), botCount
}

func TestUplinkDisabledStaysQuiet(t *testing.T) {
	c := NewClient(Options{
		InitialConfig: domain.HubUplinkConfig{Enabled: false},
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	c.Start(ctx)
	defer c.Stop()

	time.Sleep(50 * time.Millisecond)
	v := c.View()
	if v.Status != domain.UplinkStatusDisabled || v.LastError != "" {
		t.Fatalf("expected disabled status without error, got %+v", v)
	}
	if st := c.Reconnect(); st != domain.UplinkStatusDisabled {
		t.Fatalf("expected reconnect when disabled to stay disabled, got %s", st)
	}
}

func TestUplinkConnectHelloReconnectAndHotDisable(t *testing.T) {
	var (
		mu          sync.Mutex
		authHeaders []string
		activeConns []*websocket.Conn
	)
	helloCh := make(chan HelloPayload, 4)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		mu.Lock()
		authHeaders = append(authHeaders, r.Header.Get("Authorization"))
		activeConns = append(activeConns, conn)
		mu.Unlock()

		_, data, err := conn.Read(r.Context())
		if err != nil {
			return
		}
		var hello HelloPayload
		if err := json.Unmarshal(data, &hello); err == nil {
			helloCh <- hello
		}

		// Reply with hub_welcome
		welcome, _ := json.Marshal(map[string]any{
			"type":       "hub_welcome",
			"pairingId":  "pair-1",
			"hubVersion": "0.2.0",
			"ts":         time.Now().UTC().Format(time.RFC3339Nano),
		})
		_ = conn.Write(r.Context(), websocket.MessageText, welcome)

		for {
			if _, _, err := conn.Read(r.Context()); err != nil {
				return
			}
		}
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")

	c := NewClient(Options{
		InitialConfig: domain.HubUplinkConfig{
			Enabled:   true,
			HubURL:    wsURL,
			NodeToken: "hn_uplinksecret999",
		},
		HelloProvider: func() HelloPayload {
			return HelloPayload{
				NodeID:   "node-test-1",
				Name:     "edge-node",
				Hostname: "edge-host",
				OS:       "darwin",
				Arch:     "arm64",
				Version:  "0.1.0-test",
				DetectedFrameworks: []domain.DetectedFramework{
					{ID: domain.FrameworkAntigravity, Label: "Antigravity (ACP)", Command: "agy", Args: []string{"acp"}, Available: true},
				},
			}
		},
		HeartbeatInterval: 100 * time.Millisecond,
		InitialBackoff:    50 * time.Millisecond,
		MaxBackoff:        200 * time.Millisecond,
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	c.Start(ctx)
	defer c.Stop()

	select {
	case h := <-helloCh:
		if h.Type != "node_hello" || h.NodeID != "node-test-1" || len(h.DetectedFrameworks) != 1 {
			t.Fatalf("unexpected hello payload: %+v", h)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for node_hello")
	}

	view := c.View()
	if view.Status != domain.UplinkStatusConnected || !view.HasNodeToken || view.NodeTokenPreview != "hn_***" {
		t.Fatalf("unexpected connected view: %+v", view)
	}

	mu.Lock()
	if len(authHeaders) == 0 || authHeaders[0] != "Bearer hn_uplinksecret999" {
		mu.Unlock()
		t.Fatalf("expected Bearer auth header, got %v", authHeaders)
	}
	firstConn := activeConns[0]
	mu.Unlock()
	_ = firstConn.Close(websocket.StatusGoingAway, "simulated drop")

	select {
	case h2 := <-helloCh:
		if h2.NodeID != "node-test-1" {
			t.Fatalf("unexpected reconnect hello: %+v", h2)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for automatic reconnect")
	}

	// Hot disable via UpdateConfig
	c.UpdateConfig(domain.HubUplinkConfig{Enabled: false, HubURL: wsURL})
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if c.View().Status == domain.UplinkStatusDisabled {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("expected disabled status after hot config update, got %+v", c.View())
}

func TestUplinkAll12RPCMethodsAndErrorMapping(t *testing.T) {
	handler := newFakeCommandHandler()

	type serverHandle struct {
		conn *websocket.Conn
		mu   sync.Mutex
	}
	sendServer := func(sh *serverHandle, payload any) {
		raw, _ := json.Marshal(payload)
		sh.mu.Lock()
		defer sh.mu.Unlock()
		_ = sh.conn.Write(context.Background(), websocket.MessageText, raw)
	}

	connReady := make(chan *serverHandle, 1)
	framesCh := make(chan map[string]any, 64)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		sh := &serverHandle{conn: conn}
		connReady <- sh
		for {
			_, data, err := conn.Read(r.Context())
			if err != nil {
				return
			}
			var m map[string]any
			if err := json.Unmarshal(data, &m); err == nil {
				framesCh <- m
			}
		}
	}))
	defer srv.Close()

	c := NewClient(Options{
		InitialConfig: domain.HubUplinkConfig{
			Enabled:   true,
			HubURL:    "ws" + strings.TrimPrefix(srv.URL, "http"),
			NodeToken: "hn_rpctest123",
		},
		HelloProvider: func() HelloPayload {
			info := handler.NodeInfo()
			return HelloPayload{
				NodeID:             info.NodeID,
				Name:               info.Name,
				Hostname:           info.Hostname,
				OS:                 info.OS,
				Arch:               info.Arch,
				Version:            info.Version,
				Bots:               handler.ListBots(),
				DetectedFrameworks: info.DetectedFrameworks,
			}
		},
		Handler:           handler,
		HeartbeatInterval: 10 * time.Second,
		InitialBackoff:    50 * time.Millisecond,
		MaxBackoff:        200 * time.Millisecond,
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	c.Start(ctx)
	defer c.Stop()

	sh := <-connReady
	// First frame must be node_hello
	hello := <-framesCh
	if hello["type"] != "node_hello" {
		t.Fatalf("expected node_hello, got %+v", hello)
	}

	// Send hub_welcome & ping -> expect pong
	sendServer(sh, map[string]any{"type": "hub_welcome", "pairingId": "pair-rpc", "hubVersion": "0.2.0"})
	sendServer(sh, map[string]any{"type": "ping"})
	waitType := func(wantType string) map[string]any {
		t.Helper()
		deadline := time.After(3 * time.Second)
		for {
			select {
			case f := <-framesCh:
				if f["type"] == wantType {
					return f
				}
			case <-deadline:
				t.Fatalf("timed out waiting for frame type %q", wantType)
			}
		}
	}
	waitType("pong")

	callRPC := func(reqID, method string, params map[string]any) map[string]any {
		t.Helper()
		sendServer(sh, map[string]any{
			"type":   "rpc_request",
			"reqId":  reqID,
			"method": method,
			"params": params,
		})
		deadline := time.After(3 * time.Second)
		for {
			select {
			case f := <-framesCh:
				if f["type"] == "rpc_response" && f["reqId"] == reqID {
					return f
				}
			case <-deadline:
				t.Fatalf("timed out waiting for rpc_response %s (%s)", reqID, method)
			}
		}
	}

	// 1. get_info
	if r := callRPC("r1", "get_info", nil); r["ok"] != true {
		t.Fatalf("get_info failed: %+v", r)
	}
	// 2. list_bots (empty)
	if r := callRPC("r2", "list_bots", nil); r["ok"] != true {
		t.Fatalf("list_bots failed: %+v", r)
	}
	// 3. create_bot
	rCreate := callRPC("r3", "create_bot", map[string]any{
		"name":       "Worker-1",
		"framework":  "custom",
		"command":    "echo",
		"workingDir": t.TempDir(),
	})
	if rCreate["ok"] != true {
		t.Fatalf("create_bot failed: %+v", rCreate)
	}
	botID := rCreate["data"].(map[string]any)["bot"].(map[string]any)["id"].(string)

	// 4. update_bot
	rUpdate := callRPC("r4", "update_bot", map[string]any{
		"botId": botID,
		"name":  "Worker-1-Renamed",
	})
	if rUpdate["ok"] != true || rUpdate["data"].(map[string]any)["bot"].(map[string]any)["name"] != "Worker-1-Renamed" {
		t.Fatalf("update_bot failed: %+v", rUpdate)
	}

	// 5. start_bot
	if r := callRPC("r5", "start_bot", map[string]any{"botId": botID}); r["ok"] != true {
		t.Fatalf("start_bot failed: %+v", r)
	}
	// 6. restart_bot
	if r := callRPC("r6", "restart_bot", map[string]any{"botId": botID}); r["ok"] != true {
		t.Fatalf("restart_bot failed: %+v", r)
	}
	// 7. send_prompt
	if r := callRPC("r7", "send_prompt", map[string]any{"botId": botID, "text": "hello remote"}); r["ok"] != true {
		t.Fatalf("send_prompt failed: %+v", r)
	}
	// 8. interrupt_bot
	if r := callRPC("r8", "interrupt_bot", map[string]any{"botId": botID}); r["ok"] != true || r["data"].(map[string]any)["interrupted"] != true {
		t.Fatalf("interrupt_bot failed: %+v", r)
	}
	// 9. get_messages
	rMsgs := callRPC("r9", "get_messages", map[string]any{"botId": botID, "limit": 50})
	if rMsgs["ok"] != true || len(rMsgs["data"].(map[string]any)["messages"].([]any)) != 1 {
		t.Fatalf("get_messages failed: %+v", rMsgs)
	}
	// 10. get_logs
	rLogs := callRPC("r10", "get_logs", map[string]any{"limit": 10, "level": "error"})
	if rLogs["ok"] != true || len(rLogs["data"].(map[string]any)["entries"].([]any)) != 1 {
		t.Fatalf("get_logs failed: %+v", rLogs)
	}
	// 11. stop_bot
	if r := callRPC("r11", "stop_bot", map[string]any{"botId": botID}); r["ok"] != true {
		t.Fatalf("stop_bot failed: %+v", r)
	}
	// 12..17: HUB-26 inspect & git RPCs
	if r := callRPC("r13", "inspect_changes", map[string]any{"botId": botID}); r["ok"] != true {
		t.Fatalf("inspect_changes failed: %+v", r)
	}
	if r := callRPC("r13f", "inspect_changes", map[string]any{"botId": botID, "path": ".env"}); r["ok"] != false || r["error"].(map[string]any)["code"] != string(domain.ErrForbidden) {
		t.Fatalf("expected FORBIDDEN on inspect_changes(.env), got %+v", r)
	}
	if r := callRPC("r14", "list_files", map[string]any{"botId": botID, "maxDepth": 2}); r["ok"] != true {
		t.Fatalf("list_files failed: %+v", r)
	}
	if r := callRPC("r15", "read_file", map[string]any{"botId": botID, "path": "main.go"}); r["ok"] != true {
		t.Fatalf("read_file failed: %+v", r)
	}
	if r := callRPC("r15f", "read_file", map[string]any{"botId": botID, "path": ".env"}); r["ok"] != false || r["error"].(map[string]any)["code"] != string(domain.ErrForbidden) {
		t.Fatalf("expected FORBIDDEN on read_file(.env), got %+v", r)
	}
	if r := callRPC("r16", "grep_files", map[string]any{"botId": botID, "query": "main"}); r["ok"] != true {
		t.Fatalf("grep_files failed: %+v", r)
	}
	if r := callRPC("r17", "git_sync", map[string]any{"botId": botID, "repoUrl": "/git/ws-default/demo.git", "branch": "main"}); r["ok"] != true {
		t.Fatalf("git_sync failed: %+v", r)
	}
	if r := callRPC("r18", "git_push_branch", map[string]any{"botId": botID, "repoUrl": "/git/ws-default/demo.git"}); r["ok"] != true {
		t.Fatalf("git_push_branch failed: %+v", r)
	}
	// 18. delete_bot
	if r := callRPC("r12", "delete_bot", map[string]any{"botId": botID}); r["ok"] != true || r["data"].(map[string]any)["deleted"] != true {
		t.Fatalf("delete_bot failed: %+v", r)
	}

	// Error mapping checks: NOT_FOUND, VALIDATION_ERROR, BOT_START_FAILED
	rNotFound := callRPC("err1", "start_bot", map[string]any{"botId": "nbot-missing"})
	if rNotFound["ok"] != false || rNotFound["error"].(map[string]any)["code"] != string(domain.ErrNotFound) {
		t.Fatalf("expected NOT_FOUND, got %+v", rNotFound)
	}
	rBadMethod := callRPC("err2", "unknown_method", nil)
	if rBadMethod["ok"] != false || rBadMethod["error"].(map[string]any)["code"] != string(domain.ErrValidation) {
		t.Fatalf("expected VALIDATION_ERROR, got %+v", rBadMethod)
	}
	rFailCreate := callRPC("err3", "create_bot", map[string]any{
		"name":       "FailBot",
		"framework":  "custom",
		"command":    "fail-start",
		"workingDir": t.TempDir(),
	})
	failID := rFailCreate["data"].(map[string]any)["bot"].(map[string]any)["id"].(string)
	rStartFail := callRPC("err4", "start_bot", map[string]any{"botId": failID})
	if rStartFail["ok"] != false || rStartFail["error"].(map[string]any)["code"] != string(domain.ErrBotStart) {
		t.Fatalf("expected BOT_START_FAILED, got %+v", rStartFail)
	}

	// Concurrent RPC burst to verify single-writer serialization under -race
	const burst = 12
	for i := 0; i < burst; i++ {
		sendServer(sh, map[string]any{
			"type":   "rpc_request",
			"reqId":  fmt.Sprintf("burst-%d", i),
			"method": "list_bots",
		})
	}
	seen := make(map[string]bool)
	deadline := time.After(3 * time.Second)
	for len(seen) < burst {
		select {
		case f := <-framesCh:
			if f["type"] == "rpc_response" {
				if id, ok := f["reqId"].(string); ok && strings.HasPrefix(id, "burst-") {
					seen[id] = true
				}
			}
		case <-deadline:
			t.Fatalf("only got %d/%d concurrent RPC responses", len(seen), burst)
		}
	}
}

func TestUplinkSubBotStreamNodeEventsAndDisconnectCleanup(t *testing.T) {
	handler := newFakeCommandHandler()
	bot, err := handler.CreateBot(domain.CreateBotRequest{
		Name:       "StreamBot",
		Framework:  domain.FrameworkCustom,
		Command:    "echo",
		WorkingDir: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}

	var connMu sync.Mutex
	var currentConn *websocket.Conn
	connCh := make(chan *websocket.Conn, 4)
	framesCh := make(chan map[string]any, 64)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		connMu.Lock()
		currentConn = conn
		connMu.Unlock()
		connCh <- conn
		for {
			_, data, err := conn.Read(r.Context())
			if err != nil {
				return
			}
			var m map[string]any
			if err := json.Unmarshal(data, &m); err == nil {
				framesCh <- m
			}
		}
	}))
	defer srv.Close()

	c := NewClient(Options{
		InitialConfig: domain.HubUplinkConfig{
			Enabled:   true,
			HubURL:    "ws" + strings.TrimPrefix(srv.URL, "http"),
			NodeToken: "hn_stream123",
		},
		HelloProvider: func() HelloPayload {
			return HelloPayload{NodeID: "node-stream", Name: "stream-node", Bots: handler.ListBots()}
		},
		Handler:           handler,
		HeartbeatInterval: 10 * time.Second,
		InitialBackoff:    50 * time.Millisecond,
		MaxBackoff:        150 * time.Millisecond,
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	c.Start(ctx)
	defer c.Stop()

	conn1 := <-connCh
	if h := <-framesCh; h["type"] != "node_hello" {
		t.Fatalf("expected node_hello, got %+v", h)
	}

	// Wait until SubscribeNode is attached
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		n, _ := handler.subCounts()
		if n == 1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	// Emit log_entry (must be filtered out!), bot_updated, and node_updated
	handler.emitNode(domain.NodeEvent{
		Type:  "log_entry",
		TS:    "2026-12-26T00:00:00Z",
		BotID: bot.Bot.ID,
		Log:   &domain.NodeLogEntry{ID: "l1", Level: domain.LogInfo, Message: "should not flood"},
	})
	bCopy := bot
	handler.emitNode(domain.NodeEvent{
		Type:  "bot_updated",
		TS:    "2026-12-26T00:00:01Z",
		BotID: bot.Bot.ID,
		Bot:   &bCopy,
	})
	handler.emitNode(domain.NodeEvent{
		Type:  "node_updated",
		TS:    "2026-12-26T00:00:02Z",
		BotID: bot.Bot.ID,
	})

	var sawBotUpdated, sawNodeUpdated bool
	waitDeadline := time.After(3 * time.Second)
	for !sawBotUpdated || !sawNodeUpdated {
		select {
		case f := <-framesCh:
			if f["type"] == "node_event" {
				ev := f["event"].(map[string]any)
				if ev["type"] == "log_entry" {
					t.Fatalf("log_entry must never be pushed over uplink: %+v", f)
				}
				if ev["type"] == "bot_updated" {
					sawBotUpdated = true
				}
				if ev["type"] == "node_updated" {
					if _, hasBots := ev["bots"]; !hasBots {
						t.Fatalf("node_updated should carry bots snapshot: %+v", ev)
					}
					sawNodeUpdated = true
				}
			}
		case <-waitDeadline:
			t.Fatalf("timed out waiting for node events (botUpdated=%v nodeUpdated=%v)", sawBotUpdated, sawNodeUpdated)
		}
	}

	// Subscribe to bot stream
	subFrame, _ := json.Marshal(map[string]any{"type": "sub_bot", "botId": bot.Bot.ID})
	_ = conn1.Write(ctx, websocket.MessageText, subFrame)

	// Expect immediate connected bot_event
	connectedEv := <-framesCh
	if connectedEv["type"] != "bot_event" || connectedEv["botId"] != bot.Bot.ID || connectedEv["event"].(map[string]any)["type"] != "connected" {
		t.Fatalf("expected bot_event connected, got %+v", connectedEv)
	}

	// Stream delta + turn_end concurrently
	handler.emitBot(bot.Bot.ID, domain.BotStreamEvent{Type: "delta", TurnID: "t1", Text: "hello ", TS: "2026-12-26T00:00:03Z"})
	handler.emitBot(bot.Bot.ID, domain.BotStreamEvent{Type: "turn_end", TurnID: "t1", Text: "hello world", Status: "done", TS: "2026-12-26T00:00:04Z"})

	ev1 := <-framesCh
	ev2 := <-framesCh
	if ev1["event"].(map[string]any)["type"] != "delta" || ev2["event"].(map[string]any)["type"] != "turn_end" {
		t.Fatalf("unexpected bot stream events: %+v / %+v", ev1, ev2)
	}

	// Unsubscribe bot and verify cleanup
	unsubFrame, _ := json.Marshal(map[string]any{"type": "unsub_bot", "botId": bot.Bot.ID})
	_ = conn1.Write(ctx, websocket.MessageText, unsubFrame)
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		_, bCount := handler.subCounts()
		if bCount == 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, bCount := handler.subCounts(); bCount != 0 {
		t.Fatalf("expected 0 bot subscriptions after unsub_bot, got %d", bCount)
	}

	// Re-subscribe, then drop WS connection -> verify automatic cleanup + reconnect recovery!
	_ = conn1.Write(ctx, websocket.MessageText, subFrame)
	_ = <-framesCh // connected

	connMu.Lock()
	toDrop := currentConn
	connMu.Unlock()
	_ = toDrop.Close(websocket.StatusGoingAway, "force drop")

	// Wait for fresh reconnection
	conn2 := <-connCh
	_ = conn2
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		nCount, bCount := handler.subCounts()
		if nCount == 1 && bCount == 0 {
			return // old botSub was cleaned up on disconnect and nodeSub re-established cleanly!
		}
		time.Sleep(15 * time.Millisecond)
	}
	nCount, bCount := handler.subCounts()
	t.Fatalf("expected post-reconnect subCounts=(1,0), got (%d,%d)", nCount, bCount)
}

func TestUplinkMCPTunnelRoundTripDisconnectAndTimeout(t *testing.T) {
	// 1. Offline client fails fast with ErrUplinkOffline
	offlineClient := NewClient(Options{InitialConfig: domain.HubUplinkConfig{Enabled: false}})
	if _, _, err := offlineClient.SendMCPRequest(context.Background(), "bot-1", http.MethodPost, json.RawMessage(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)); !errors.Is(err, ErrUplinkOffline) {
		t.Fatalf("expected ErrUplinkOffline when disconnected, got %v", err)
	}

	var (
		connMu      sync.Mutex
		activeConn  *websocket.Conn
		holdMode    bool
		dropOnReq   bool
	)
	connectedCh := make(chan struct{}, 4)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		connMu.Lock()
		activeConn = conn
		connMu.Unlock()

		for {
			_, data, err := conn.Read(r.Context())
			if err != nil {
				return
			}
			var f map[string]any
			if err := json.Unmarshal(data, &f); err != nil {
				continue
			}
			switch f["type"] {
			case "node_hello":
				select {
				case connectedCh <- struct{}{}:
				default:
				}
			case "mcp_request":
				connMu.Lock()
				hold := holdMode
				drop := dropOnReq
				connMu.Unlock()
				if drop {
					_ = conn.Close(websocket.StatusGoingAway, "simulated drop mid-mcp")
					return
				}
				if hold {
					continue
				}
				reqID, _ := f["reqId"].(string)
				method, _ := f["method"].(string)
				resp := map[string]any{
					"type":  "mcp_response",
					"reqId": reqID,
				}
				if method == http.MethodDelete {
					resp["status"] = http.StatusNoContent
				} else {
					resp["status"] = http.StatusOK
					resp["body"] = map[string]any{
						"jsonrpc": "2.0",
						"id":      1,
						"result": map[string]any{
							"botId": f["botId"],
						},
					}
				}
				raw, _ := json.Marshal(resp)
				_ = conn.Write(r.Context(), websocket.MessageText, raw)
			}
		}
	}))
	defer srv.Close()

	c := NewClient(Options{
		InitialConfig: domain.HubUplinkConfig{
			Enabled:   true,
			HubURL:    "ws" + strings.TrimPrefix(srv.URL, "http"),
			NodeToken: "hn_mcptunnel_123",
		},
		HelloProvider:     func() HelloPayload { return HelloPayload{NodeID: "node-mcp", Name: "mcp-node"} },
		HeartbeatInterval: 10 * time.Second,
		InitialBackoff:    50 * time.Millisecond,
		MaxBackoff:        150 * time.Millisecond,
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	c.Start(ctx)
	defer c.Stop()

	select {
	case <-connectedCh:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for uplink connect")
	}
	// Wait briefly for activeSession assignment after node_hello
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if c.View().Status == domain.UplinkStatusConnected {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	// 2. Normal POST & DELETE round-trips + concurrent burst
	status, body, err := c.SendMCPRequest(ctx, "bot-center-1", http.MethodPost, json.RawMessage(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
	if err != nil || status != http.StatusOK || !strings.Contains(string(body), "bot-center-1") {
		t.Fatalf("unexpected POST mcp_response: status=%d body=%s err=%v", status, string(body), err)
	}
	delStatus, _, err := c.SendMCPRequest(ctx, "bot-center-1", http.MethodDelete, nil)
	if err != nil || delStatus != http.StatusNoContent {
		t.Fatalf("unexpected DELETE mcp_response: status=%d err=%v", delStatus, err)
	}

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			st, b, reqErr := c.SendMCPRequest(ctx, fmt.Sprintf("bot-%d", idx), http.MethodPost, json.RawMessage(`{"jsonrpc":"2.0","id":1,"method":"ping"}`))
			if reqErr != nil || st != http.StatusOK || !strings.Contains(string(b), fmt.Sprintf("bot-%d", idx)) {
				t.Errorf("concurrent SendMCPRequest %d failed: status=%d body=%s err=%v", idx, st, string(b), reqErr)
			}
		}(i)
	}
	wg.Wait()

	// 3. Context timeout cancellation
	connMu.Lock()
	holdMode = true
	connMu.Unlock()
	tCtx, tCancel := context.WithTimeout(ctx, 80*time.Millisecond)
	defer tCancel()
	if _, _, err := c.SendMCPRequest(tCtx, "bot-timeout", http.MethodPost, json.RawMessage(`{"jsonrpc":"2.0","id":2,"method":"tools/call"}`)); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected context.DeadlineExceeded, got %v", err)
	}

	// 4. Abrupt disconnect fails pending request fast with ErrUplinkOffline
	connMu.Lock()
	holdMode = false
	dropOnReq = true
	_ = activeConn
	connMu.Unlock()
	start := time.Now()
	if _, _, err := c.SendMCPRequest(ctx, "bot-drop", http.MethodPost, json.RawMessage(`{"jsonrpc":"2.0","id":3,"method":"tools/call"}`)); !errors.Is(err, ErrUplinkOffline) {
		t.Fatalf("expected ErrUplinkOffline on mid-flight disconnect, got %v", err)
	}
	if time.Since(start) > 2*time.Second {
		t.Fatalf("disconnect rejection took too long: %s", time.Since(start))
	}
}

func TestUplinkPongTimeoutTriggersReconnectAndRecordsLastPongAt(t *testing.T) {
	var (
		mu          sync.Mutex
		connCount   int
		releaseConn1 = make(chan struct{})
	)
	conn2Ready := make(chan struct{}, 1)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		defer conn.Close(websocket.StatusNormalClosure, "")

		// Read node_hello on both connections
		if _, _, err := conn.Read(r.Context()); err != nil {
			return
		}

		mu.Lock()
		connCount++
		n := connCount
		mu.Unlock()

		if n == 1 {
			// Connection 1 simulates a half-open frozen peer: stop reading so RFC 6455 Ping never gets a Pong!
			select {
			case <-releaseConn1:
			case <-r.Context().Done():
			case <-time.After(5 * time.Second):
			}
			return
		}

		// Connection 2 reads normally so coder/websocket automatically replies to Ping with Pong.
		select {
		case conn2Ready <- struct{}{}:
		default:
		}
		for {
			if _, _, err := conn.Read(r.Context()); err != nil {
				return
			}
		}
	}))
	defer func() {
		close(releaseConn1)
		srv.Close()
	}()

	c := NewClient(Options{
		InitialConfig: domain.HubUplinkConfig{
			Enabled:   true,
			HubURL:    "ws" + strings.TrimPrefix(srv.URL, "http"),
			NodeToken: "hn_pongtest123",
		},
		HelloProvider:     func() HelloPayload { return HelloPayload{NodeID: "node-pong", Name: "pong-node"} },
		HeartbeatInterval: 30 * time.Millisecond,
		PongTimeout:       70 * time.Millisecond,
		InitialBackoff:    30 * time.Millisecond,
		MaxBackoff:        100 * time.Millisecond,
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	c.Start(ctx)
	defer c.Stop()

	// Must automatically disconnect connection 1 due to pong timeout and establish connection 2!
	select {
	case <-conn2Ready:
	case <-time.After(4 * time.Second):
		t.Fatalf("expected pong timeout to trigger reconnect to conn 2; view=%+v", c.View())
	}

	// On connection 2, heartbeat ping succeeds and updates LastPongAt.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		v := c.View()
		if v.Status == domain.UplinkStatusConnected && v.LastPongAt != "" {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("expected LastPongAt to be recorded after healthy ping/pong, got %+v", c.View())
}

func TestUplinkFullQueueDroppedFramesCounter(t *testing.T) {
	var (
		mu       sync.Mutex
		warnLogs []string
	)
	c := NewClient(Options{
		InitialConfig: domain.HubUplinkConfig{Enabled: false},
		Log: func(level domain.LogLevel, msg string) {
			if level == domain.LogWarn {
				mu.Lock()
				warnLogs = append(warnLogs, msg)
				mu.Unlock()
			}
		},
	})

	// Construct a session without starting the writer so sendCh fills deterministically.
	sess := newUplinkSession(nil, nil, c.log, c.recordDroppedFrame, c.recordPong)
	for i := 0; i < uplinkSendBuffer; i++ {
		if !sess.enqueue(map[string]any{"type": "pong", "seq": i}) {
			t.Fatalf("expected enqueue %d to succeed before buffer full", i)
		}
	}
	for i := 0; i < 5; i++ {
		if sess.enqueue(map[string]any{"type": "pong", "overflow": i}) {
			t.Fatalf("expected overflow enqueue %d to be dropped", i)
		}
	}

	v := c.View()
	if v.DroppedFrames != 5 {
		t.Fatalf("expected DroppedFrames=5, got %d", v.DroppedFrames)
	}
	mu.Lock()
	warnCount := len(warnLogs)
	mu.Unlock()
	if warnCount != 1 {
		t.Fatalf("expected throttled warn log count=1 for rapid burst, got %d", warnCount)
	}
}
