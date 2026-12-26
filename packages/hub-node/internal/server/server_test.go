package server

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/acp"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/runtime"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/store"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/webui"
)

// TestServerMockACPHelper provides a real stdio ACP mock subprocess for end-to-end HTTP+WS tests.
func TestServerMockACPHelper(t *testing.T) {
	if os.Getenv("HUB_NODE_SERVER_MOCK_ACP") != "1" {
		return
	}
	enc := json.NewEncoder(os.Stdout)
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
			_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"protocolVersion": 1}})
		case "session/new", "session/load", "session/resume":
			_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"sessionId": "sess-srv-1"}})
		case "session/prompt":
			var txt string
			if blocks, ok := req.Params["prompt"].([]any); ok && len(blocks) > 0 {
				if b, ok := blocks[0].(map[string]any); ok {
					txt, _ = b["text"].(string)
				}
			}
			botLabel := os.Getenv("MOCK_BOT_LABEL")
			_ = enc.Encode(map[string]any{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]any{
					"update": map[string]any{
						"sessionUpdate": "agent_message_chunk",
						"content":       map[string]any{"type": "text", "text": botLabel + ":" + txt},
					},
				},
			})
			_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"stopReason": "end_turn"}})
		}
	}
	os.Exit(0)
}

func newTestServer(t *testing.T, apiToken string, webDist string) (*httptest.Server, *runtime.Manager) {
	t.Helper()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	mgr, err := runtime.NewManager(runtime.ManagerOptions{
		Store:      st,
		Logger:     runtime.NewLogger(runtime.LoggerOptions{FilePath: st.LogFilePath()}),
		ListenAddr: "127.0.0.1:0",
		RunnerFactory: func(bot domain.NodeBotRecord) (domain.AgentRunner, error) {
			return acp.NewAdapter(acp.AdapterConfig{
				Framework: bot.Framework,
				Command:   exe,
				Args:      []string{"-test.run=^TestServerMockACPHelper$"},
				ExtraEnv: map[string]string{
					"HUB_NODE_SERVER_MOCK_ACP": "1",
					"MOCK_BOT_LABEL":           bot.Name,
				},
				InitTimeout: 5 * time.Second,
				StopGrace:   300 * time.Millisecond,
			}), nil
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	srv := New(Options{
		Manager:  mgr,
		APIToken: apiToken,
		WebDist:  webDist,
	})
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(func() {
		ts.Close()
		mgr.Shutdown(context.Background())
	})
	return ts, mgr
}

func doJSON(t *testing.T, method, url string, body any, headers map[string]string) (*http.Response, map[string]any) {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			t.Fatalf("encode body: %v", err)
		}
	}
	req, err := http.NewRequest(method, url, &buf)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("http.Do %s %s: %v", method, url, err)
	}
	defer resp.Body.Close()

	var parsed map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&parsed)
	return resp, parsed
}

func TestRESTEnvelopeAuthAndSPAIsolation(t *testing.T) {
	webDist := t.TempDir()
	if err := os.WriteFile(filepath.Join(webDist, "index.html"), []byte("<html><body>hub-node-spa</body></html>"), 0o600); err != nil {
		t.Fatalf("write index.html: %v", err)
	}

	ts, _ := newTestServer(t, "secret-local-token", webDist)

	// /health stays accessible without auth and carries X-Request-Id
	resp, env := doJSON(t, http.MethodGet, ts.URL+"/health", nil, map[string]string{"X-Request-Id": "req_custom_1234"})
	if resp.StatusCode != http.StatusOK || resp.Header.Get("X-Request-Id") != "req_custom_1234" || env["ok"] != true {
		t.Fatalf("unexpected /health response: status=%d hdr=%q body=%+v", resp.StatusCode, resp.Header.Get("X-Request-Id"), env)
	}

	// /api/* requires Bearer token when configured
	resp, env = doJSON(t, http.MethodGet, ts.URL+"/api/node/info", nil, nil)
	if resp.StatusCode != http.StatusUnauthorized || env["ok"] != false {
		t.Fatalf("expected 401 without token, got %d %+v", resp.StatusCode, env)
	}

	authHdr := map[string]string{"Authorization": "Bearer secret-local-token"}

	// /api/node/info with valid token
	resp, env = doJSON(t, http.MethodGet, ts.URL+"/api/node/info", nil, authHdr)
	if resp.StatusCode != http.StatusOK || env["ok"] != true {
		t.Fatalf("expected 200 /api/node/info, got %d %+v", resp.StatusCode, env)
	}

	// Unknown /api/* must return JSON ROUTE_NOT_FOUND, never SPA HTML
	resp, env = doJSON(t, http.MethodGet, ts.URL+"/api/does-not-exist", nil, authHdr)
	if resp.StatusCode != http.StatusNotFound || env["ok"] != false {
		t.Fatalf("expected JSON 404 for unknown /api/*, got %d %+v", resp.StatusCode, env)
	}
	errObj, _ := env["error"].(map[string]any)
	if errObj["code"] != string(domain.ErrRouteNotFound) {
		t.Fatalf("expected ROUTE_NOT_FOUND, got %+v", errObj)
	}

	// SPA serves index.html on / and client routes with HUB-32 no-cache headers, and /assets/* with immutable cache headers
	if err := os.MkdirAll(filepath.Join(webDist, "assets"), 0o700); err != nil {
		t.Fatalf("mkdir assets: %v", err)
	}
	if err := os.WriteFile(filepath.Join(webDist, "assets", "app-abc123.js"), []byte("console.log('ok');"), 0o600); err != nil {
		t.Fatalf("write asset js: %v", err)
	}

	for _, htmlPath := range []string{"/", "/index.html", "/bots/settings"} {
		spaResp, err := http.Get(ts.URL + htmlPath)
		if err != nil {
			t.Fatalf("GET SPA %s: %v", htmlPath, err)
		}
		spaResp.Body.Close()
		if spaResp.StatusCode != http.StatusOK || !strings.Contains(spaResp.Header.Get("Content-Type"), "text/html") {
			t.Fatalf("expected SPA HTML 200 for %s, got %d %q", htmlPath, spaResp.StatusCode, spaResp.Header.Get("Content-Type"))
		}
		if cc := spaResp.Header.Get("Cache-Control"); cc != "no-cache, no-store, must-revalidate" {
			t.Fatalf("expected no-cache Cache-Control on %s, got %q", htmlPath, cc)
		}
		if spaResp.Header.Get("Pragma") != "no-cache" || spaResp.Header.Get("Expires") != "0" {
			t.Fatalf("expected Pragma=no-cache & Expires=0 on %s, got pragma=%q expires=%q", htmlPath, spaResp.Header.Get("Pragma"), spaResp.Header.Get("Expires"))
		}
	}

	assetResp, err := http.Get(ts.URL + "/assets/app-abc123.js")
	if err != nil {
		t.Fatalf("GET asset: %v", err)
	}
	assetResp.Body.Close()
	if assetResp.StatusCode != http.StatusOK || assetResp.Header.Get("Cache-Control") != "public, max-age=31536000, immutable" {
		t.Fatalf("expected immutable Cache-Control on /assets/*, got %d %q", assetResp.StatusCode, assetResp.Header.Get("Cache-Control"))
	}

	// Creating a Bot with a Windows UNC workingDir must be rejected with 400 VALIDATION_ERROR
	rUNC, envUNC := doJSON(t, http.MethodPost, ts.URL+"/api/bots", map[string]any{
		"name":       "UNCBot",
		"framework":  "custom",
		"command":    "/usr/bin/true",
		"workingDir": `\\evil.com\share`,
	}, authHdr)
	if rUNC.StatusCode != http.StatusBadRequest || envUNC["error"].(map[string]any)["code"] != string(domain.ErrValidation) {
		t.Fatalf("expected 400 VALIDATION_ERROR on UNC workingDir, got %d %+v", rUNC.StatusCode, envUNC)
	}

	// PUT /api/node/config + POST /api/node/uplink/reconnect
	resp, env = doJSON(t, http.MethodPut, ts.URL+"/api/node/config", map[string]any{
		"name": "lab-node",
		"hubUplink": map[string]any{
			"enabled":   false,
			"nodeToken": "hn_topsecret123",
		},
	}, authHdr)
	if resp.StatusCode != http.StatusOK || env["ok"] != true {
		t.Fatalf("PUT /api/node/config failed: %d %+v", resp.StatusCode, env)
	}
	dataObj := env["data"].(map[string]any)
	uplinkObj := dataObj["hubUplink"].(map[string]any)
	if uplinkObj["nodeTokenPreview"] != "hn_***" || uplinkObj["hasNodeToken"] != true {
		t.Fatalf("expected masked token preview, got %+v", uplinkObj)
	}

	resp, env = doJSON(t, http.MethodPost, ts.URL+"/api/node/uplink/reconnect", nil, authHdr)
	if resp.StatusCode != http.StatusOK || env["ok"] != true {
		t.Fatalf("POST /api/node/uplink/reconnect failed: %d %+v", resp.StatusCode, env)
	}

	// GET /api/logs
	resp, env = doJSON(t, http.MethodGet, ts.URL+"/api/logs?limit=50", nil, authHdr)
	if resp.StatusCode != http.StatusOK || env["ok"] != true {
		t.Fatalf("GET /api/logs failed: %d %+v", resp.StatusCode, env)
	}
}

func TestSingleMultiplexedWSSwitchBotZeroDisconnect(t *testing.T) {
	ts, _ := newTestServer(t, "", "")

	// Create 2 Bots via REST
	workA := t.TempDir()
	workB := t.TempDir()
	disabled := false

	respA, envA := doJSON(t, http.MethodPost, ts.URL+"/api/bots", map[string]any{
		"name":       "Alpha",
		"framework":  "custom",
		"command":    "/bin/true",
		"workingDir": workA,
		"enabled":    disabled,
	}, nil)
	if respA.StatusCode != http.StatusCreated {
		t.Fatalf("create Bot A failed: %d %+v", respA.StatusCode, envA)
	}
	botAID := envA["data"].(map[string]any)["bot"].(map[string]any)["id"].(string)

	respB, envB := doJSON(t, http.MethodPost, ts.URL+"/api/bots", map[string]any{
		"name":       "Beta",
		"framework":  "custom",
		"command":    "/bin/true",
		"workingDir": workB,
		"enabled":    disabled,
	}, nil)
	if respB.StatusCode != http.StatusCreated {
		t.Fatalf("create Bot B failed: %d %+v", respB.StatusCode, envB)
	}
	botBID := envB["data"].(map[string]any)["bot"].(map[string]any)["id"].(string)

	// Start both bots via REST
	if r, _ := doJSON(t, http.MethodPost, ts.URL+"/api/bots/"+botAID+"/start", nil, nil); r.StatusCode != http.StatusOK {
		t.Fatalf("start A failed: %d", r.StatusCode)
	}
	if r, _ := doJSON(t, http.MethodPost, ts.URL+"/api/bots/"+botBID+"/start", nil, nil); r.StatusCode != http.StatusOK {
		t.Fatalf("start B failed: %d", r.StatusCode)
	}

	// Open a SINGLE WebSocket connection for the entire test
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ws"
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("WS dial failed: %v", err)
	}
	defer conn.Close(websocket.StatusNormalClosure, "")

	readFrame := func() map[string]any {
		t.Helper()
		_, raw, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("WS read failed: %v", err)
		}
		var m map[string]any
		if err := json.Unmarshal(raw, &m); err != nil {
			t.Fatalf("WS unmarshal failed: %v", err)
		}
		return m
	}
	sendFrame := func(payload map[string]any) {
		t.Helper()
		raw, _ := json.Marshal(payload)
		if err := conn.Write(ctx, websocket.MessageText, raw); err != nil {
			t.Fatalf("WS write failed: %v", err)
		}
	}

	// 1. Expect ws_connected handshake
	first := readFrame()
	if first["type"] != "ws_connected" {
		t.Fatalf("expected ws_connected, got %+v", first)
	}

	// 2. Ping/Pong
	sendFrame(map[string]any{"type": "ping"})
	if pong := readFrame(); pong["type"] != "pong" {
		t.Fatalf("expected pong, got %+v", pong)
	}

	// 3. Subscribe to Bot A and send prompt over WS
	sendFrame(map[string]any{"type": "sub_bot", "botId": botAID})
	connA := readFrame()
	if connA["type"] != "bot_event" || connA["botId"] != botAID {
		t.Fatalf("expected bot_event connected for A, got %+v", connA)
	}
	if connA["event"].(map[string]any)["type"] != "connected" {
		t.Fatalf("expected connected event, got %+v", connA)
	}

	sendFrame(map[string]any{"type": "send", "botId": botAID, "text": "hi-a"})
	var gotATurnEnd bool
	for !gotATurnEnd {
		f := readFrame()
		if f["type"] == "bot_event" && f["botId"] == botAID {
			ev := f["event"].(map[string]any)
			if ev["type"] == "turn_end" {
				if ev["text"] != "Alpha:hi-a" {
					t.Fatalf("unexpected Bot A reply: %+v", ev)
				}
				gotATurnEnd = true
			}
		}
	}

	// 4. Switch to Bot B on the EXACT SAME WS connection (zero disconnect!)
	sendFrame(map[string]any{"type": "sub_bot", "botId": botBID})
	connB := readFrame()
	if connB["type"] != "bot_event" || connB["botId"] != botBID || connB["event"].(map[string]any)["type"] != "connected" {
		t.Fatalf("expected bot_event connected for B, got %+v", connB)
	}

	// Trigger prompt on Bot A via REST and Bot B via WS; WS should ONLY deliver Bot B's bot_events!
	rPrompt, _ := doJSON(t, http.MethodPost, ts.URL+"/api/bots/"+botAID+"/prompt", map[string]any{"text": "background-a"}, nil)
	if rPrompt.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202 on REST prompt, got %d", rPrompt.StatusCode)
	}
	sendFrame(map[string]any{"type": "send", "botId": botBID, "text": "hi-b"})

	var gotBTurnEnd bool
	for !gotBTurnEnd {
		f := readFrame()
		if f["type"] == "bot_event" {
			if f["botId"] == botAID {
				t.Fatalf("received stale Bot A event after switching to Bot B: %+v", f)
			}
			if f["botId"] == botBID {
				ev := f["event"].(map[string]any)
				if ev["type"] == "turn_end" {
					if ev["text"] != "Beta:hi-b" {
						t.Fatalf("unexpected Bot B reply: %+v", ev)
					}
					gotBTurnEnd = true
				}
			}
		}
	}

	// 5. Verify GET /api/bots/:id/messages returns persisted history
	rMsgs, envMsgs := doJSON(t, http.MethodGet, ts.URL+"/api/bots/"+botBID+"/messages?limit=10", nil, nil)
	if rMsgs.StatusCode != http.StatusOK || envMsgs["ok"] != true {
		t.Fatalf("GET messages failed: %d %+v", rMsgs.StatusCode, envMsgs)
	}
	msgs := envMsgs["data"].(map[string]any)["messages"].([]any)
	if len(msgs) != 2 {
		t.Fatalf("expected 2 messages on Bot B, got %d", len(msgs))
	}
}

func TestEmptyWebDistDoesNotLeakCWDAndBlocksForeignOrigin(t *testing.T) {
	ts, _ := newTestServer(t, "", "")

	// When WebDist is empty:
	// - Without synced embedded dist, GET /go.mod and GET / must return JSON 404 (never CWD files).
	// - With synced embedded dist, GET /go.mod falls back to embedded SPA HTML and NEVER leaks CWD go.mod.
	if _, hasEmbedded := webui.EmbeddedDistFS(); hasEmbedded {
		resp, err := http.Get(ts.URL + "/go.mod")
		if err != nil {
			t.Fatalf("GET /go.mod: %v", err)
		}
		rawBody, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK || !strings.Contains(resp.Header.Get("Content-Type"), "text/html") || strings.Contains(string(rawBody), "module github.com/lumos-dev88") {
			t.Fatalf("expected embedded SPA fallback without leaking CWD go.mod, got %d %q", resp.StatusCode, resp.Header.Get("Content-Type"))
		}
	} else {
		resp, env := doJSON(t, http.MethodGet, ts.URL+"/go.mod", nil, nil)
		if resp.StatusCode != http.StatusNotFound || env["ok"] != false {
			t.Fatalf("expected 404 for /go.mod with empty WebDist, got %d %+v", resp.StatusCode, env)
		}
		resp, env = doJSON(t, http.MethodGet, ts.URL+"/", nil, nil)
		if resp.StatusCode != http.StatusNotFound || env["ok"] != false {
			t.Fatalf("expected 404 for / with empty WebDist, got %d %+v", resp.StatusCode, env)
		}
	}

	// Foreign browser Origin must be rejected with 403 on /api/* and /ws.
	resp, env := doJSON(t, http.MethodPost, ts.URL+"/api/bots", map[string]any{
		"name":       "evil",
		"framework":  "custom",
		"command":    "/bin/true",
		"workingDir": t.TempDir(),
	}, map[string]string{"Origin": "https://evil.example"})
	if resp.StatusCode != http.StatusForbidden || env["ok"] != false {
		t.Fatalf("expected 403 for foreign Origin on POST /api/bots, got %d %+v", resp.StatusCode, env)
	}

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/ws"
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_, wsResp, wsErr := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Origin": []string{"https://evil.example"}},
	})
	if wsErr == nil {
		t.Fatalf("expected WS dial with foreign Origin to fail")
	}
	if wsResp != nil && wsResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for foreign Origin on WS, got %d", wsResp.StatusCode)
	}

	// Loopback Origin (e.g. local Vite dev server) must succeed with CORS headers and WS upgrade.
	resp, env = doJSON(t, http.MethodGet, ts.URL+"/api/node/info", nil, map[string]string{"Origin": "http://localhost:5173"})
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Access-Control-Allow-Origin") != "http://localhost:5173" {
		t.Fatalf("expected 200 + echoed loopback ACAO, got %d acao=%q body=%+v", resp.StatusCode, resp.Header.Get("Access-Control-Allow-Origin"), env)
	}
	conn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Origin": []string{"http://localhost:5173"}},
	})
	if err != nil {
		t.Fatalf("expected loopback WS Origin to succeed, got %v", err)
	}
	_ = conn.Close(websocket.StatusNormalClosure, "")
}

func TestLocalInspectRESTRoutesAndNodeGitEngine(t *testing.T) {
	ts, _ := newTestServer(t, "", "")

	// GET /api/node/info includes gitEngine
	resp, env := doJSON(t, http.MethodGet, ts.URL+"/api/node/info", nil, nil)
	if resp.StatusCode != http.StatusOK || env["ok"] != true {
		t.Fatalf("GET /api/node/info failed: %d %+v", resp.StatusCode, env)
	}
	data := env["data"].(map[string]any)
	gitEng, ok := data["gitEngine"].(map[string]any)
	if !ok || (gitEng["mode"] != "system" && gitEng["mode"] != "builtin") {
		t.Fatalf("expected gitEngine in /api/node/info, got %+v", data["gitEngine"])
	}

	workDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(workDir, "app.go"), []byte("package app\n// hello marker\n"), 0o600); err != nil {
		t.Fatalf("write app.go: %v", err)
	}
	if err := os.WriteFile(filepath.Join(workDir, ".env"), []byte("SECRET=1\n"), 0o600); err != nil {
		t.Fatalf("write .env: %v", err)
	}

	disabled := false
	respCreate, envCreate := doJSON(t, http.MethodPost, ts.URL+"/api/bots", map[string]any{
		"name":       "InspectBot",
		"framework":  "custom",
		"command":    "/usr/bin/true",
		"workingDir": workDir,
		"enabled":    disabled,
	}, nil)
	if respCreate.StatusCode != http.StatusCreated {
		t.Fatalf("create bot failed: %d %+v", respCreate.StatusCode, envCreate)
	}
	botID := envCreate["data"].(map[string]any)["bot"].(map[string]any)["id"].(string)

	// 1. GET /api/bots/{id}/changes (initial snapshot baseline, then modify)
	rChg, envChg := doJSON(t, http.MethodGet, ts.URL+"/api/bots/"+botID+"/changes", nil, nil)
	if rChg.StatusCode != http.StatusOK || envChg["data"].(map[string]any)["mode"] != "snapshot" {
		t.Fatalf("GET changes baseline failed: %d %+v", rChg.StatusCode, envChg)
	}
	if err := os.WriteFile(filepath.Join(workDir, "app.go"), []byte("package app\n// hello marker v2\n"), 0o600); err != nil {
		t.Fatalf("modify app.go: %v", err)
	}
	rChg2, envChg2 := doJSON(t, http.MethodGet, ts.URL+"/api/bots/"+botID+"/changes?path=app.go", nil, nil)
	if rChg2.StatusCode != http.StatusOK || !strings.Contains(envChg2["data"].(map[string]any)["diff"].(string), "+// hello marker v2") {
		t.Fatalf("GET changes diff failed: %d %+v", rChg2.StatusCode, envChg2)
	}

	// 2. GET /api/bots/{id}/files
	rFiles, envFiles := doJSON(t, http.MethodGet, ts.URL+"/api/bots/"+botID+"/files?maxDepth=2", nil, nil)
	if rFiles.StatusCode != http.StatusOK || len(envFiles["data"].(map[string]any)["entries"].([]any)) != 1 {
		t.Fatalf("GET files failed: %d %+v", rFiles.StatusCode, envFiles)
	}

	// 3. GET /api/bots/{id}/file (normal + 403 on .env)
	rFile, envFile := doJSON(t, http.MethodGet, ts.URL+"/api/bots/"+botID+"/file?path=app.go&startLine=1&endLine=2", nil, nil)
	if rFile.StatusCode != http.StatusOK || !strings.Contains(envFile["data"].(map[string]any)["content"].(string), "package app") {
		t.Fatalf("GET file failed: %d %+v", rFile.StatusCode, envFile)
	}
	rSens, envSens := doJSON(t, http.MethodGet, ts.URL+"/api/bots/"+botID+"/file?path=.env", nil, nil)
	if rSens.StatusCode != http.StatusForbidden || envSens["error"].(map[string]any)["code"] != string(domain.ErrForbidden) {
		t.Fatalf("expected 403 FORBIDDEN on .env, got %d %+v", rSens.StatusCode, envSens)
	}

	// 4. GET /api/bots/{id}/grep
	rGrep, envGrep := doJSON(t, http.MethodGet, ts.URL+"/api/bots/"+botID+"/grep?query=marker", nil, nil)
	if rGrep.StatusCode != http.StatusOK || len(envGrep["data"].(map[string]any)["matches"].([]any)) != 1 {
		t.Fatalf("GET grep failed: %d %+v", rGrep.StatusCode, envGrep)
	}
}

func TestLocalMCPProxyAuthOfflineAndEndToEndTunnel(t *testing.T) {
	const externalAPIToken = "external-control-api-token"
	ts, mgr := newTestServer(t, externalAPIToken, "")
	localSecret := mgr.LocalMCPSecret()
	validHdr := map[string]string{"Authorization": "Bearer " + localSecret}

	rpcBody := map[string]any{"jsonrpc": "2.0", "id": 42, "method": "tools/list", "params": map[string]any{}}
	notifBody := map[string]any{"jsonrpc": "2.0", "method": "notifications/initialized"}

	// 1. Auth checks: missing / wrong prefix / wrong token / external apiToken -> 401 JSON-RPC error
	for name, hdr := range map[string]map[string]string{
		"missing":         nil,
		"wrong-prefix":    {"Authorization": "Basic " + localSecret},
		"wrong-token":     {"Authorization": "Bearer wrong-secret"},
		"external-api":    {"Authorization": "Bearer " + externalAPIToken},
	} {
		for _, method := range []string{http.MethodPost, http.MethodDelete} {
			var body any
			if method == http.MethodPost {
				body = rpcBody
			}
			resp, parsed := doJSON(t, method, ts.URL+"/mcp/bots/bot-center-1", body, hdr)
			if resp.StatusCode != http.StatusUnauthorized {
				t.Fatalf("%s %s (%s): expected 401, got %d %+v", method, name, "/mcp/bots/bot-center-1", resp.StatusCode, parsed)
			}
			if parsed["jsonrpc"] != "2.0" {
				t.Fatalf("%s (%s): expected JSON-RPC error envelope, got %+v", method, name, parsed)
			}
		}
	}

	// Foreign browser Origin blocked with 403 even with valid localMcpSecret
	respOrigin, _ := doJSON(t, http.MethodPost, ts.URL+"/mcp/bots/bot-center-1", rpcBody, map[string]string{
		"Authorization": "Bearer " + localSecret,
		"Origin":        "https://evil.example",
	})
	if respOrigin.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for foreign Origin on /mcp/bots/, got %d", respOrigin.StatusCode)
	}

	// 2. Offline semantics: request with id -> 503 -32003; notification without id -> 202; DELETE -> 503 -32003
	respOff, parsedOff := doJSON(t, http.MethodPost, ts.URL+"/mcp/bots/bot-center-1", rpcBody, validHdr)
	if respOff.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when uplink offline, got %d %+v", respOff.StatusCode, parsedOff)
	}
	errObj, _ := parsedOff["error"].(map[string]any)
	if errObj["code"] != float64(-32003) || parsedOff["id"] != float64(42) {
		t.Fatalf("expected JSON-RPC -32003 with id=42, got %+v", parsedOff)
	}

	respNotif, _ := doJSON(t, http.MethodPost, ts.URL+"/mcp/bots/bot-center-1", notifBody, validHdr)
	if respNotif.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202 for offline JSON-RPC notification, got %d", respNotif.StatusCode)
	}

	respDelOff, parsedDelOff := doJSON(t, http.MethodDelete, ts.URL+"/mcp/bots/bot-center-1", nil, validHdr)
	if respDelOff.StatusCode != http.StatusServiceUnavailable || parsedDelOff["error"].(map[string]any)["code"] != float64(-32003) {
		t.Fatalf("expected 503 -32003 on offline DELETE, got %d %+v", respDelOff.StatusCode, parsedDelOff)
	}

	// 3. Online end-to-end tunnel through mock Center Hub /ws/node
	hubConnected := make(chan struct{}, 2)
	mockHub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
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
				case hubConnected <- struct{}{}:
				default:
				}
			case "mcp_request":
				reqID, _ := f["reqId"].(string)
				botID, _ := f["botId"].(string)
				method, _ := f["method"].(string)
				resp := map[string]any{
					"type":  "mcp_response",
					"reqId": reqID,
				}
				switch {
				case botID == "bot-forbidden":
					resp["status"] = http.StatusForbidden
					resp["body"] = map[string]any{
						"jsonrpc": "2.0",
						"id":      42,
						"error":   map[string]any{"code": -32003, "message": "FORBIDDEN"},
					}
				case method == http.MethodDelete:
					resp["status"] = http.StatusNoContent
				default:
					resp["status"] = http.StatusOK
					resp["body"] = map[string]any{
						"jsonrpc": "2.0",
						"id":      42,
						"result": map[string]any{
							"tools": []map[string]any{{"name": "blackboard_read"}},
						},
					}
				}
				raw, _ := json.Marshal(resp)
				_ = conn.Write(r.Context(), websocket.MessageText, raw)
			}
		}
	}))
	defer mockHub.Close()

	enabled := true
	hubWSURL := "ws" + strings.TrimPrefix(mockHub.URL, "http") + "/ws/node"
	if _, err := mgr.UpdateNodeConfig(domain.NodeConfigPatch{
		HubUplink: &domain.HubUplinkPatch{
			Enabled:   &enabled,
			HubURL:    &hubWSURL,
			NodeToken: domain.OptionalString{Set: true, Value: "hn_e2e_tunnel_tok"},
		},
	}); err != nil {
		t.Fatalf("enable uplink: %v", err)
	}

	select {
	case <-hubConnected:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for mock Hub WS connect")
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if mgr.NodeInfo().HubUplink.Status == domain.UplinkStatusConnected {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}

	// Online POST 200 pass-through
	respOK, parsedOK := doJSON(t, http.MethodPost, ts.URL+"/mcp/bots/bot-center-1", rpcBody, validHdr)
	if respOK.StatusCode != http.StatusOK || parsedOK["jsonrpc"] != "2.0" {
		t.Fatalf("expected 200 JSON-RPC tunnel response, got %d %+v", respOK.StatusCode, parsedOK)
	}
	tools := parsedOK["result"].(map[string]any)["tools"].([]any)
	if len(tools) != 1 || tools[0].(map[string]any)["name"] != "blackboard_read" {
		t.Fatalf("unexpected tunneled tools result: %+v", parsedOK)
	}

	// Online POST 403 pass-through
	resp403, parsed403 := doJSON(t, http.MethodPost, ts.URL+"/mcp/bots/bot-forbidden", rpcBody, validHdr)
	if resp403.StatusCode != http.StatusForbidden || parsed403["error"].(map[string]any)["code"] != float64(-32003) {
		t.Fatalf("expected 403 pass-through, got %d %+v", resp403.StatusCode, parsed403)
	}

	// Online DELETE 204 pass-through
	respDel, _ := doJSON(t, http.MethodDelete, ts.URL+"/mcp/bots/bot-center-1", nil, validHdr)
	if respDel.StatusCode != http.StatusNoContent {
		t.Fatalf("expected 204 on online DELETE, got %d", respDel.StatusCode)
	}
}

func TestNodeDiagnosticsEndpointAndZeroSecretLeak(t *testing.T) {
	const (
		apiToken  = "diag-super-secret-api-token-777"
		nodeToken = "hn_diag_secret_token_do_not_leak_999"
	)
	ts, mgr := newTestServer(t, apiToken, "")
	localSecret := mgr.LocalMCPSecret()

	// Configure uplink with secret token (remains disconnected in unit test, exercising sanitization too)
	enabled := true
	hubURL := "ws://127.0.0.1:1/ws/node"
	if _, err := mgr.UpdateNodeConfig(domain.NodeConfigPatch{
		HubUplink: &domain.HubUplinkPatch{
			Enabled:   &enabled,
			HubURL:    &hubURL,
			NodeToken: domain.OptionalString{Set: true, Value: nodeToken},
		},
	}); err != nil {
		t.Fatalf("UpdateNodeConfig: %v", err)
	}

	// Unauthenticated request rejected with 401
	respUnauth, _ := doJSON(t, http.MethodGet, ts.URL+"/api/node/diagnostics", nil, nil)
	if respUnauth.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without apiToken, got %d", respUnauth.StatusCode)
	}

	// Authenticated request returns 200 ApiEnvelope with 4 checks and zero plaintext secrets
	hdr := map[string]string{"Authorization": "Bearer " + apiToken}
	resp, env := doJSON(t, http.MethodGet, ts.URL+"/api/node/diagnostics", nil, hdr)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on GET /api/node/diagnostics, got %d %+v", resp.StatusCode, env)
	}
	if okVal, _ := env["ok"].(bool); !okVal {
		t.Fatalf("expected ok=true envelope, got %+v", env)
	}
	data, ok := env["data"].(map[string]any)
	if !ok {
		t.Fatalf("expected data object, got %+v", env)
	}
	checks, ok := data["checks"].([]any)
	if !ok || len(checks) != 4 {
		t.Fatalf("expected 4 doctor checks, got %+v", data["checks"])
	}
	wantIDs := []string{"uplink", "mcp_tunnel", "git_engine", "acp_frameworks"}
	for i, wantID := range wantIDs {
		item := checks[i].(map[string]any)
		if item["id"] != wantID {
			t.Fatalf("check[%d].id = %v, want %q", i, item["id"], wantID)
		}
	}

	raw, _ := json.Marshal(env)
	body := string(raw)
	for _, secret := range []string{apiToken, nodeToken, localSecret} {
		if strings.Contains(body, secret) {
			t.Fatalf("GET /api/node/diagnostics leaked secret %q in response:\n%s", secret, body)
		}
	}
}
