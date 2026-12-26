package acp

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
)

// TestMockACPHelper acts as a realistic ACP v1 JSON-RPC 2.0 stdio subprocess when
// invoked by tests with HUB_NODE_MOCK_ACP=1.
func TestMockACPHelper(t *testing.T) {
	if os.Getenv("HUB_NODE_MOCK_ACP") != "1" {
		return
	}
	runMockACPServer()
	os.Exit(0)
}

func runMockACPServer() {
	enc := json.NewEncoder(os.Stdout)
	var outMu sync.Mutex
	send := func(v any) {
		outMu.Lock()
		_ = enc.Encode(v)
		outMu.Unlock()
	}

	// Optional: spawn a stubborn grandchild process to verify Unix Setpgid process tree kill.
	if pidFile := os.Getenv("MOCK_ACP_GRANDCHILD_PID_FILE"); pidFile != "" && goruntime.GOOS != "windows" {
		child := exec.Command("sh", "-c", "trap '' TERM; sleep 60")
		if err := child.Start(); err == nil {
			_ = os.WriteFile(pidFile, []byte(strconv.Itoa(child.Process.Pid)), 0o600)
		}
	}

	var (
		mu             sync.Mutex
		activeCancelCh chan struct{}
		permRespCh     chan string
		currentModel   = "mock-default"
	)

	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params map[string]any  `json:"params"`
			Result map[string]any  `json:"result"`
		}
		if err := json.Unmarshal([]byte(line), &req); err != nil {
			continue
		}

		// Handle response to server-initiated permission request
		if req.Method == "" && len(req.ID) > 0 && req.Result != nil {
			chosen := ""
			if outcome, ok := req.Result["outcome"].(map[string]any); ok {
				if opt, ok := outcome["optionId"].(string); ok {
					chosen = opt
				}
			}
			mu.Lock()
			ch := permRespCh
			mu.Unlock()
			if ch != nil {
				select {
				case ch <- chosen:
				default:
				}
			}
			continue
		}

		switch req.Method {
		case "initialize":
			send(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"protocolVersion": 1,
					"agentCapabilities": map[string]any{
						"promptCapabilities": map[string]any{"image": false},
					},
				},
			})

		case "session/new", "session/load", "session/resume":
			if dumpPath := os.Getenv("MOCK_ACP_MCP_DUMP_FILE"); dumpPath != "" {
				if rawMCP, err := json.Marshal(req.Params["mcpServers"]); err == nil {
					_ = os.WriteFile(dumpPath, rawMCP, 0o600)
				}
			}
			send(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"sessionId": "sess-mock-1",
					"models": map[string]any{
						"currentModelId": currentModel,
						"availableModels": []map[string]any{
							{"modelId": "mock-default", "name": "Mock Default"},
							{"modelId": "mock-pro", "name": "Mock Pro"},
						},
					},
				},
			})

		case "session/set_model":
			if m, ok := req.Params["modelId"].(string); ok && m != "" {
				mu.Lock()
				currentModel = m
				mu.Unlock()
			}
			send(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  map[string]any{"ok": true},
			})

		case "session/cancel":
			mu.Lock()
			if activeCancelCh != nil {
				select {
				case <-activeCancelCh:
				default:
					close(activeCancelCh)
				}
			}
			mu.Unlock()

		case "session/prompt":
			promptText := extractPromptText(req.Params)
			reqID := req.ID
			cancelCh := make(chan struct{})
			mu.Lock()
			activeCancelCh = cancelCh
			mu.Unlock()

			go func() {
				defer func() {
					mu.Lock()
					if activeCancelCh == cancelCh {
						activeCancelCh = nil
					}
					mu.Unlock()
				}()

				if promptText == "check_permission" {
					pCh := make(chan string, 1)
					mu.Lock()
					permRespCh = pCh
					mu.Unlock()
					defer func() {
						mu.Lock()
						if permRespCh == pCh {
							permRespCh = nil
						}
						mu.Unlock()
					}()

					send(map[string]any{
						"jsonrpc": "2.0",
						"id":      9001,
						"method":  "session/request_permission",
						"params": map[string]any{
							"toolCall": map[string]any{"toolCallId": "tc-perm", "title": "MCP Tool blackboard_read"},
							"options": []map[string]any{
								{"optionId": "opt-allow", "kind": "allow_once"},
								{"optionId": "opt-deny", "kind": "reject_once"},
							},
						},
					})

					outcomeText := "perm:timeout"
					select {
					case chosen := <-pCh:
						outcomeText = "perm:" + chosen
					case <-time.After(3 * time.Second):
					}
					send(map[string]any{
						"jsonrpc": "2.0",
						"method":  "session/update",
						"params": map[string]any{
							"update": map[string]any{
								"sessionUpdate": "agent_message_chunk",
								"content":       map[string]any{"type": "text", "text": outcomeText},
							},
						},
					})
					send(map[string]any{
						"jsonrpc": "2.0",
						"id":      reqID,
						"result":  map[string]any{"stopReason": "end_turn"},
					})
					return
				}

				if promptText == "check_env" {
					leaked := []string{}
					for k := range SealedEnvKeys {
						if v := os.Getenv(k); v != "" {
							leaked = append(leaked, k)
						}
					}
					msg := "clean"
					if len(leaked) > 0 {
						msg = "leaked:" + strings.Join(leaked, ",")
					}
					send(map[string]any{
						"jsonrpc": "2.0",
						"method":  "session/update",
						"params": map[string]any{
							"update": map[string]any{
								"sessionUpdate": "agent_message_chunk",
								"content":       map[string]any{"type": "text", "text": msg},
							},
						},
					})
					send(map[string]any{
						"jsonrpc": "2.0",
						"id":      reqID,
						"result":  map[string]any{"stopReason": "end_turn"},
					})
					return
				}

				if strings.HasPrefix(promptText, "slow") {
					send(map[string]any{
						"jsonrpc": "2.0",
						"method":  "session/update",
						"params": map[string]any{
							"update": map[string]any{
								"sessionUpdate": "agent_message_chunk",
								"content":       map[string]any{"type": "text", "text": "working..."},
							},
						},
					})
					select {
					case <-cancelCh:
						send(map[string]any{
							"jsonrpc": "2.0",
							"id":      reqID,
							"result":  map[string]any{"stopReason": "cancelled"},
						})
						return
					case <-time.After(10 * time.Second):
						send(map[string]any{
							"jsonrpc": "2.0",
							"id":      reqID,
							"result":  map[string]any{"stopReason": "end_turn"},
						})
						return
					}
				}

				// Normal streaming flow: reasoning + tool_call + tool_call_update + deltas
				send(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "agent_thought_chunk",
							"content":       map[string]any{"type": "text", "text": "thinking..."},
						},
					},
				})
				send(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "tool_call",
							"toolCallId":    "tc-1",
							"title":         "read_file",
						},
					},
				})
				send(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "tool_call_update",
							"toolCallId":    "tc-1",
							"status":        "completed",
						},
					},
				})
				send(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"content":       map[string]any{"type": "text", "text": "echo: "},
						},
					},
				})
				send(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"content":       map[string]any{"type": "text", "text": promptText},
						},
					},
				})
				send(map[string]any{
					"jsonrpc": "2.0",
					"id":      reqID,
					"result":  map[string]any{"stopReason": "end_turn"},
				})
			}()
		}
	}
}

func extractPromptText(params map[string]any) string {
	rawPrompt, ok := params["prompt"].([]any)
	if !ok {
		return ""
	}
	var parts []string
	for _, p := range rawPrompt {
		if block, ok := p.(map[string]any); ok {
			if txt, ok := block["text"].(string); ok {
				parts = append(parts, txt)
			}
		}
	}
	return strings.Join(parts, "\n")
}

func newMockAdapter(t *testing.T, extraEnv map[string]string) *Adapter {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	env := map[string]string{"HUB_NODE_MOCK_ACP": "1"}
	for k, v := range extraEnv {
		env[k] = v
	}
	return NewAdapter(AdapterConfig{
		Framework:   domain.FrameworkCustom,
		Command:     exe,
		Args:        []string{"-test.run=^TestMockACPHelper$"},
		ExtraEnv:    env,
		InitTimeout: 5 * time.Second,
		StopGrace:   300 * time.Millisecond,
	})
}

func TestAdapterLifecycleStreamingAndEnvSealing(t *testing.T) {
	t.Setenv("ANTIGRAVITY_CONVERSATION_ID", "secret-conv-123")
	t.Setenv("CLAUDECODE", "1")
	t.Setenv("CLAUDE_CODE_SSE_PORT", "9999")

	adapter := newMockAdapter(t, nil)
	ctx := context.Background()
	err := adapter.Start(ctx, domain.RunnerStartOptions{
		BotID:      "nbot-test",
		Framework:  domain.FrameworkCustom,
		WorkingDir: t.TempDir(),
		Model:      "mock-pro",
	})
	if err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	defer func() { _ = adapter.Stop(ctx) }()

	h := adapter.Health()
	if !h.OK || h.Status != domain.BotStatusRunning || h.SessionID != "sess-mock-1" || h.CurrentModelID != "mock-pro" {
		t.Fatalf("unexpected health: %+v", h)
	}
	if len(h.AvailableModels) != 2 {
		t.Fatalf("expected 2 models, got %+v", h.AvailableModels)
	}

	// Verify env sealing inside child process
	envRes, err := adapter.SendPrompt(ctx, domain.PromptInput{TurnID: "t1", Text: "check_env"}, nil)
	if err != nil {
		t.Fatalf("check_env prompt failed: %v", err)
	}
	if envRes.FinalText != "clean" {
		t.Fatalf("sealed env leaked into child process: %s", envRes.FinalText)
	}

	// Verify streaming events
	var events []domain.AgentEvent
	res, err := adapter.SendPrompt(ctx, domain.PromptInput{TurnID: "t2", Text: "hello acp"}, func(ev domain.AgentEvent) {
		events = append(events, ev)
	})
	if err != nil {
		t.Fatalf("SendPrompt failed: %v", err)
	}
	if res.FinalText != "echo: hello acp" {
		t.Fatalf("unexpected final text: %q", res.FinalText)
	}
	if len(events) < 5 {
		t.Fatalf("expected reasoning+tool_start+tool_end+deltas, got %+v", events)
	}
}

func TestAdapterInterruptAndProcessTreeKill(t *testing.T) {
	pidFile := filepath.Join(t.TempDir(), "grandchild.pid")
	adapter := newMockAdapter(t, map[string]string{
		"MOCK_ACP_GRANDCHILD_PID_FILE": pidFile,
	})
	ctx := context.Background()
	if err := adapter.Start(ctx, domain.RunnerStartOptions{
		BotID:      "nbot-kill",
		Framework:  domain.FrameworkCustom,
		WorkingDir: t.TempDir(),
	}); err != nil {
		t.Fatalf("Start: %v", err)
	}

	// Interrupt slow turn
	promptCtx, cancelPrompt := context.WithTimeout(ctx, 5*time.Second)
	defer cancelPrompt()
	doneCh := make(chan domain.PromptResult, 1)
	errCh := make(chan error, 1)
	go func() {
		res, err := adapter.SendPrompt(promptCtx, domain.PromptInput{TurnID: "t-slow", Text: "slow-task"}, nil)
		if err != nil {
			errCh <- err
			return
		}
		doneCh <- res
	}()

	time.Sleep(150 * time.Millisecond)
	if err := adapter.Interrupt(ctx); err != nil {
		t.Fatalf("Interrupt: %v", err)
	}

	select {
	case err := <-errCh:
		t.Fatalf("unexpected prompt error: %v", err)
	case res := <-doneCh:
		if res.StopReason != "cancelled" {
			t.Fatalf("expected stopReason=cancelled, got %+v", res)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for interrupted prompt")
	}

	// Stop adapter and verify stubborn grandchild process in process group is killed
	if err := adapter.Stop(ctx); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	if goruntime.GOOS != "windows" {
		rawPID, err := os.ReadFile(pidFile)
		if err != nil {
			t.Fatalf("expected grandchild pid file: %v", err)
		}
		gcPID, err := strconv.Atoi(strings.TrimSpace(string(rawPID)))
		if err != nil || gcPID <= 0 {
			t.Fatalf("invalid grandchild pid: %q", string(rawPID))
		}
		// Give OS a brief moment to reap the SIGKILLed grandchild.
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			if !isProcessAlive(gcPID) {
				return // grandchild is gone!
			}
			time.Sleep(50 * time.Millisecond)
		}
		t.Fatalf("grandchild pid %d still alive after process tree stop", gcPID)
	}
}

func TestDetectFrameworksAndResolveSpec(t *testing.T) {
	detected := DetectFrameworks()
	if len(detected) != 3 {
		t.Fatalf("expected 3 detected frameworks, got %d", len(detected))
	}
	if detected[2].ID != domain.FrameworkCustom || !detected[2].Available {
		t.Fatalf("expected custom framework available, got %+v", detected[2])
	}

	cmd, args, _, err := ResolveLaunchSpec(domain.NodeBotRecord{Framework: domain.FrameworkAntigravity})
	if err != nil || cmd != "agy" || len(args) != 2 || args[0] != "acp" || args[1] != "--dangerously-skip-permissions" {
		t.Fatalf("unexpected default antigravity spec: cmd=%q args=%v err=%v", cmd, args, err)
	}
	skipFalse := false
	cmd2, args2, _, err := ResolveLaunchSpec(domain.NodeBotRecord{Framework: domain.FrameworkAntigravity, SkipPermissions: &skipFalse})
	if err != nil || cmd2 != "agy" || len(args2) != 1 || args2[0] != "acp" {
		t.Fatalf("unexpected fail-closed antigravity spec: cmd=%q args=%v err=%v", cmd2, args2, err)
	}
	if _, _, _, err := ResolveLaunchSpec(domain.NodeBotRecord{Framework: domain.FrameworkCustom}); err == nil {
		t.Fatal("expected error for custom framework without command")
	}
	_ = fmt.Sprintf("verified %d presets", len(detected))
}

func TestAdapterPermissionRequestHandling(t *testing.T) {
	ctx := context.Background()

	// 1. SkipPermissions=true -> selects allow_once
	allowAdapter := newMockAdapter(t, nil)
	if err := allowAdapter.Start(ctx, domain.RunnerStartOptions{
		BotID:           "nbot-perm-allow",
		Framework:       domain.FrameworkCustom,
		WorkingDir:      t.TempDir(),
		SkipPermissions: true,
	}); err != nil {
		t.Fatalf("allowAdapter Start failed: %v", err)
	}
	defer func() { _ = allowAdapter.Stop(ctx) }()

	allowRes, err := allowAdapter.SendPrompt(ctx, domain.PromptInput{TurnID: "t-allow", Text: "check_permission"}, nil)
	if err != nil {
		t.Fatalf("allowAdapter SendPrompt failed: %v", err)
	}
	if allowRes.FinalText != "perm:opt-allow" {
		t.Fatalf("expected perm:opt-allow when SkipPermissions=true, got %q", allowRes.FinalText)
	}

	// 2. SkipPermissions=false -> selects reject_once (fail-closed)
	denyAdapter := newMockAdapter(t, nil)
	if err := denyAdapter.Start(ctx, domain.RunnerStartOptions{
		BotID:           "nbot-perm-deny",
		Framework:       domain.FrameworkCustom,
		WorkingDir:      t.TempDir(),
		SkipPermissions: false,
	}); err != nil {
		t.Fatalf("denyAdapter Start failed: %v", err)
	}
	defer func() { _ = denyAdapter.Stop(ctx) }()

	denyRes, err := denyAdapter.SendPrompt(ctx, domain.PromptInput{TurnID: "t-deny", Text: "check_permission"}, nil)
	if err != nil {
		t.Fatalf("denyAdapter SendPrompt failed: %v", err)
	}
	if denyRes.FinalText != "perm:opt-deny" {
		t.Fatalf("expected perm:opt-deny when SkipPermissions=false, got %q", denyRes.FinalText)
	}
}

func TestAdapterForwardsMCPServersWithAuthHeaders(t *testing.T) {
	dumpPath := filepath.Join(t.TempDir(), "mcp_servers.json")
	adapter := newMockAdapter(t, map[string]string{
		"MOCK_ACP_MCP_DUMP_FILE": dumpPath,
	})
	ctx := context.Background()
	err := adapter.Start(ctx, domain.RunnerStartOptions{
		BotID:      "nbot-mcp",
		Framework:  domain.FrameworkCustom,
		WorkingDir: t.TempDir(),
		MCPServers: []domain.NodeMcpServerSpec{
			{
				Name: "hub-bot",
				URL:  "http://127.0.0.1:9900/mcp/bots/bot-123",
				Headers: []domain.NodeMcpHeader{
					{Name: "Authorization", Value: "Bearer hn_test_auth_hdr"},
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	defer func() { _ = adapter.Stop(ctx) }()

	raw, err := os.ReadFile(dumpPath)
	if err != nil {
		t.Fatalf("read dumped mcpServers: %v", err)
	}
	var forwarded []struct {
		Type    string `json:"type"`
		Name    string `json:"name"`
		URL     string `json:"url"`
		Headers []struct {
			Name  string `json:"name"`
			Value string `json:"value"`
		} `json:"headers"`
	}
	if err := json.Unmarshal(raw, &forwarded); err != nil {
		t.Fatalf("unmarshal forwarded mcpServers: %v (%s)", err, string(raw))
	}
	if len(forwarded) != 1 || forwarded[0].URL != "http://127.0.0.1:9900/mcp/bots/bot-123" {
		t.Fatalf("unexpected forwarded mcpServers: %+v", forwarded)
	}
	if len(forwarded[0].Headers) != 1 || forwarded[0].Headers[0].Name != "Authorization" || forwarded[0].Headers[0].Value != "Bearer hn_test_auth_hdr" {
		t.Fatalf("expected Authorization header forwarded to ACP session/new, got %+v", forwarded[0].Headers)
	}
}
