package runtime

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/acp"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/store"
)

// TestMockACPRuntimeHelper runs a lightweight ACP v1 stdio mock subprocess for runtime tests.
func TestMockACPRuntimeHelper(t *testing.T) {
	if os.Getenv("HUB_NODE_RUNTIME_MOCK_ACP") != "1" {
		return
	}
	enc := json.NewEncoder(os.Stdout)
	var outMu sync.Mutex
	send := func(v any) {
		outMu.Lock()
		_ = enc.Encode(v)
		outMu.Unlock()
	}

	var (
		mu       sync.Mutex
		cancelCh chan struct{}
	)

	scanner := bufio.NewScanner(os.Stdin)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params map[string]any  `json:"params"`
		}
		if err := json.Unmarshal([]byte(line), &req); err != nil {
			continue
		}
		switch req.Method {
		case "initialize":
			send(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"protocolVersion": 1}})
		case "session/new", "session/load", "session/resume":
			send(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"sessionId": "sess-rt-1"}})
		case "session/cancel":
			mu.Lock()
			if cancelCh != nil {
				select {
				case <-cancelCh:
				default:
					close(cancelCh)
				}
			}
			mu.Unlock()
		case "session/prompt":
			var txt string
			if blocks, ok := req.Params["prompt"].([]any); ok && len(blocks) > 0 {
				if b, ok := blocks[0].(map[string]any); ok {
					txt, _ = b["text"].(string)
				}
			}
			reqID := req.ID
			cCh := make(chan struct{})
			mu.Lock()
			cancelCh = cCh
			mu.Unlock()

			go func() {
				if strings.HasPrefix(txt, "slow") {
					send(map[string]any{
						"jsonrpc": "2.0",
						"method":  "session/update",
						"params": map[string]any{
							"update": map[string]any{
								"sessionUpdate": "agent_message_chunk",
								"content":       map[string]any{"type": "text", "text": "partial"},
							},
						},
					})
					select {
					case <-cCh:
						send(map[string]any{"jsonrpc": "2.0", "id": reqID, "result": map[string]any{"stopReason": "cancelled"}})
						return
					case <-time.After(5 * time.Second):
						send(map[string]any{"jsonrpc": "2.0", "id": reqID, "result": map[string]any{"stopReason": "end_turn"}})
						return
					}
				}
				send(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"content":       map[string]any{"type": "text", "text": "reply:" + txt},
						},
					},
				})
				send(map[string]any{"jsonrpc": "2.0", "id": reqID, "result": map[string]any{"stopReason": "end_turn"}})
			}()
		}
	}
	os.Exit(0)
}

func mockACPFactory(t *testing.T) domain.RunnerFactory {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	return func(bot domain.NodeBotRecord) (domain.AgentRunner, error) {
		return acp.NewAdapter(acp.AdapterConfig{
			Framework:   bot.Framework,
			Command:     exe,
			Args:        []string{"-test.run=^TestMockACPRuntimeHelper$"},
			ExtraEnv:    map[string]string{"HUB_NODE_RUNTIME_MOCK_ACP": "1"},
			InitTimeout: 5 * time.Second,
			StopGrace:   300 * time.Millisecond,
		}), nil
	}
}

func TestMultiBotConcurrencySerialQueueAndInterrupt(t *testing.T) {
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	logger := NewLogger(LoggerOptions{FilePath: st.LogFilePath()})
	mgr, err := NewManager(ManagerOptions{
		Store:         st,
		Logger:        logger,
		RunnerFactory: mockACPFactory(t),
		ListenAddr:    "127.0.0.1:0",
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer mgr.Shutdown(context.Background())

	disabled := false
	botA, err := mgr.CreateBot(domain.CreateBotRequest{
		Name:       "Bot A",
		Framework:  domain.FrameworkCustom,
		Command:    "/bin/true",
		WorkingDir: t.TempDir(),
		Enabled:    &disabled,
	})
	if err != nil {
		t.Fatalf("create Bot A: %v", err)
	}
	botB, err := mgr.CreateBot(domain.CreateBotRequest{
		Name:       "Bot B",
		Framework:  domain.FrameworkCustom,
		Command:    "/bin/true",
		WorkingDir: t.TempDir(),
		Enabled:    &disabled,
	})
	if err != nil {
		t.Fatalf("create Bot B: %v", err)
	}

	if _, err := mgr.StartBot(context.Background(), botA.Bot.ID); err != nil {
		t.Fatalf("StartBot A: %v", err)
	}
	if _, err := mgr.StartBot(context.Background(), botB.Bot.ID); err != nil {
		t.Fatalf("StartBot B: %v", err)
	}

	botBDone := make(chan domain.BotStreamEvent, 4)
	unsubB := mgr.SubscribeBot(botB.Bot.ID, func(ev domain.BotStreamEvent) {
		if ev.Type == "turn_end" {
			botBDone <- ev
		}
	})
	defer unsubB()

	botADone := make(chan domain.BotStreamEvent, 4)
	botADelta := make(chan struct{}, 2)
	unsubA := mgr.SubscribeBot(botA.Bot.ID, func(ev domain.BotStreamEvent) {
		if ev.Type == "delta" {
			select {
			case botADelta <- struct{}{}:
			default:
			}
		}
		if ev.Type == "turn_end" {
			botADone <- ev
		}
	})
	defer unsubA()

	// Start a slow turn on Bot A, then send two turns to Bot B.
	if _, err := mgr.EnqueuePrompt(botA.Bot.ID, "slow-turn"); err != nil {
		t.Fatalf("EnqueuePrompt A: %v", err)
	}
	select {
	case <-botADelta:
	case <-time.After(3 * time.Second):
		t.Fatal("Bot A slow turn did not start streaming")
	}

	if _, err := mgr.EnqueuePrompt(botB.Bot.ID, "first"); err != nil {
		t.Fatalf("EnqueuePrompt B1: %v", err)
	}
	if _, err := mgr.EnqueuePrompt(botB.Bot.ID, "second"); err != nil {
		t.Fatalf("EnqueuePrompt B2: %v", err)
	}

	// Both turns on Bot B must finish rapidly in serial FIFO order while Bot A is still blocked!
	var bEnds []domain.BotStreamEvent
	for i := 0; i < 2; i++ {
		select {
		case ev := <-botBDone:
			bEnds = append(bEnds, ev)
		case <-time.After(3 * time.Second):
			t.Fatalf("Bot B blocked by Bot A (received %d turns)", len(bEnds))
		}
	}
	if bEnds[0].Text != "reply:first" || bEnds[1].Text != "reply:second" {
		t.Fatalf("unexpected Bot B serial outputs: %+v", bEnds)
	}

	// Interrupt Bot A
	interrupted, err := mgr.InterruptBot(context.Background(), botA.Bot.ID)
	if err != nil || !interrupted {
		t.Fatalf("expected InterruptBot A=true, got %v, err=%v", interrupted, err)
	}
	select {
	case ev := <-botADone:
		if ev.Status != "interrupted" {
			t.Fatalf("expected Bot A status=interrupted, got %+v", ev)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for Bot A turn_end after interrupt")
	}

	// Verify messages persisted for Bot B
	msgsB, err := mgr.GetMessages(botB.Bot.ID, 10)
	if err != nil {
		t.Fatalf("GetMessages B: %v", err)
	}
	if len(msgsB) != 4 { // 2 user + 2 bot
		t.Fatalf("expected 4 persisted messages on Bot B, got %d", len(msgsB))
	}

	// Delete Bot A and verify cleanup
	if err := mgr.DeleteBot(context.Background(), botA.Bot.ID); err != nil {
		t.Fatalf("DeleteBot A: %v", err)
	}
	if bots := mgr.ListBots(); len(bots) != 1 || bots[0].Bot.ID != botB.Bot.ID {
		t.Fatalf("unexpected bots after delete: %+v", bots)
	}
}

func TestNodeConfigTokenRulesAndLogRedaction(t *testing.T) {
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	logger := NewLogger(LoggerOptions{FilePath: st.LogFilePath()})
	mgr, err := NewManager(ManagerOptions{
		Store:  st,
		Logger: logger,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer mgr.Shutdown(context.Background())

	// Redaction check
	entry := logger.Log(domain.LogInfo, "test", "", "Authorization: Bearer hn_secret_token_abc123")
	if strings.Contains(entry.Message, "hn_secret_token_abc123") {
		t.Fatalf("token leaked into log message: %s", entry.Message)
	}

	// Set token
	name := "my-edge-box"
	info, err := mgr.UpdateNodeConfig(domain.NodeConfigPatch{
		Name: &name,
		HubUplink: &domain.HubUplinkPatch{
			NodeToken: domain.OptionalString{Set: true, Value: "hn_mysecret123"},
		},
	})
	if err != nil {
		t.Fatalf("UpdateNodeConfig set token: %v", err)
	}
	if !info.HubUplink.HasNodeToken || info.HubUplink.NodeTokenPreview != "hn_***" {
		t.Fatalf("unexpected masked uplink view: %+v", info.HubUplink)
	}

	// Omit token -> must preserve existing token
	name2 := "my-edge-box-2"
	info2, err := mgr.UpdateNodeConfig(domain.NodeConfigPatch{
		Name:      &name2,
		HubUplink: &domain.HubUplinkPatch{},
	})
	if err != nil {
		t.Fatalf("UpdateNodeConfig omit token: %v", err)
	}
	if !info2.HubUplink.HasNodeToken || info2.HubUplink.NodeTokenPreview != "hn_***" {
		t.Fatalf("expected omitted token to be preserved: %+v", info2.HubUplink)
	}

	// Clear token with null -> must clear
	info3, err := mgr.UpdateNodeConfig(domain.NodeConfigPatch{
		HubUplink: &domain.HubUplinkPatch{
			NodeToken: domain.OptionalString{Set: true, Null: true},
		},
	})
	if err != nil {
		t.Fatalf("UpdateNodeConfig clear token: %v", err)
	}
	if info3.HubUplink.HasNodeToken || info3.HubUplink.NodeTokenPreview != "" {
		t.Fatalf("expected token cleared, got %+v", info3.HubUplink)
	}
}

func TestManagerFederationUplinkEndToEnd(t *testing.T) {
	framesCh := make(chan map[string]any, 64)
	connCh := make(chan *websocket.Conn, 1)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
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

	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	cfg, _ := st.LoadNodeConfig()
	cfg.HubUplink = domain.HubUplinkConfig{
		Enabled:   true,
		HubURL:    "ws" + strings.TrimPrefix(srv.URL, "http"),
		NodeToken: "hn_e2etest123",
	}
	if err := st.SaveNodeConfig(cfg); err != nil {
		t.Fatalf("SaveNodeConfig: %v", err)
	}

	mgr, err := NewManager(ManagerOptions{
		Store:         st,
		Logger:        NewLogger(LoggerOptions{FilePath: st.LogFilePath()}),
		RunnerFactory: mockACPFactory(t),
		ListenAddr:    "127.0.0.1:0",
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer mgr.Shutdown(context.Background())

	conn := <-connCh
	hello := <-framesCh
	if hello["type"] != "node_hello" {
		t.Fatalf("expected node_hello, got %+v", hello)
	}
	if _, ok := hello["detectedFrameworks"].([]any); !ok {
		t.Fatalf("expected detectedFrameworks in node_hello, got %+v", hello)
	}

	sendCenter := func(payload map[string]any) {
		raw, _ := json.Marshal(payload)
		if err := conn.Write(context.Background(), websocket.MessageText, raw); err != nil {
			t.Fatalf("write center frame: %v", err)
		}
	}
	waitRPC := func(reqID string) map[string]any {
		deadline := time.After(5 * time.Second)
		for {
			select {
			case f := <-framesCh:
				if f["type"] == "rpc_response" && f["reqId"] == reqID {
					return f
				}
			case <-deadline:
				t.Fatalf("timed out waiting for rpc_response %s", reqID)
			}
		}
	}

	// Create + start remote bot via RPC
	sendCenter(map[string]any{
		"type":   "rpc_request",
		"reqId":  "c1",
		"method": "create_bot",
		"params": map[string]any{
			"name":       "RemoteBot",
			"framework":  "custom",
			"command":    "/usr/bin/true",
			"workingDir": t.TempDir(),
			"enabled":    false,
		},
	})
	rCreate := waitRPC("c1")
	if rCreate["ok"] != true {
		t.Fatalf("create_bot rpc failed: %+v", rCreate)
	}
	botID := rCreate["data"].(map[string]any)["bot"].(map[string]any)["id"].(string)

	sendCenter(map[string]any{
		"type":   "rpc_request",
		"reqId":  "c2",
		"method": "start_bot",
		"params": map[string]any{"botId": botID},
	})
	if rStart := waitRPC("c2"); rStart["ok"] != true {
		t.Fatalf("start_bot rpc failed: %+v", rStart)
	}

	// Subscribe + prompt -> receive real ACP stream over uplink
	sendCenter(map[string]any{"type": "sub_bot", "botId": botID})
	sendCenter(map[string]any{
		"type":   "rpc_request",
		"reqId":  "c3",
		"method": "send_prompt",
		"params": map[string]any{"botId": botID, "text": "federation-ping"},
	})

	var sawTurnEnd bool
	deadline := time.After(5 * time.Second)
	for !sawTurnEnd {
		select {
		case f := <-framesCh:
			if f["type"] == "bot_event" && f["botId"] == botID {
				ev := f["event"].(map[string]any)
				if ev["type"] == "turn_end" && ev["text"] == "reply:federation-ping" {
					sawTurnEnd = true
				}
			}
		case <-deadline:
			t.Fatal("timed out waiting for remote bot_event turn_end")
		}
	}

	// Delete bot via RPC -> node_updated pushes empty bots snapshot
	sendCenter(map[string]any{
		"type":   "rpc_request",
		"reqId":  "c4",
		"method": "delete_bot",
		"params": map[string]any{"botId": botID},
	})
	if rDel := waitRPC("c4"); rDel["ok"] != true {
		t.Fatalf("delete_bot rpc failed: %+v", rDel)
	}
}

func TestIdleChildCrashReconcilesHealthAndAutoRecoversOnPrompt(t *testing.T) {
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	mgr, err := NewManager(ManagerOptions{
		Store:         st,
		Logger:        NewLogger(LoggerOptions{FilePath: st.LogFilePath()}),
		RunnerFactory: mockACPFactory(t),
		ListenAddr:    "127.0.0.1:0",
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer mgr.Shutdown(context.Background())

	disabled := false
	created, err := mgr.CreateBot(domain.CreateBotRequest{
		Name:       "CrashBot",
		Framework:  domain.FrameworkCustom,
		Command:    "/bin/true",
		WorkingDir: t.TempDir(),
		Enabled:    &disabled,
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	started, err := mgr.StartBot(context.Background(), created.Bot.ID)
	if err != nil || started.Runtime.PID <= 0 {
		t.Fatalf("StartBot failed: view=%+v err=%v", started, err)
	}

	// Simulate unexpected child crash while idle (cross-platform without Unix-only syscall.Kill).
	if proc, pErr := os.FindProcess(started.Runtime.PID); pErr == nil {
		_ = proc.Kill()
	}

	deadline := time.Now().Add(3 * time.Second)
	var crashedView domain.NodeBotView
	for time.Now().Before(deadline) {
		crashedView, _ = mgr.GetBot(created.Bot.ID)
		if crashedView.Runtime.Status != domain.BotStatusRunning {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if crashedView.Runtime.Status != domain.BotStatusError || crashedView.Runtime.PID != 0 {
		t.Fatalf("expected crashed bot to reconcile to error/pid=0, got %+v", crashedView.Runtime)
	}

	// Next prompt must auto-restart the runner and succeed cleanly.
	doneCh := make(chan domain.BotStreamEvent, 2)
	unsub := mgr.SubscribeBot(created.Bot.ID, func(ev domain.BotStreamEvent) {
		if ev.Type == "turn_end" {
			doneCh <- ev
		}
	})
	defer unsub()

	if _, err := mgr.EnqueuePrompt(created.Bot.ID, "after-crash"); err != nil {
		t.Fatalf("EnqueuePrompt after crash: %v", err)
	}
	select {
	case ev := <-doneCh:
		if ev.Status != "done" || ev.Text != "reply:after-crash" {
			t.Fatalf("expected clean auto-recovery reply, got %+v", ev)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for auto-recovered prompt turn_end")
	}
}
