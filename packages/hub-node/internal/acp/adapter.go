package acp

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strings"
	"sync"
	"time"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/buildinfo"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
)

const (
	defaultInitTimeout       = 20 * time.Second
	defaultPromptIdleTimeout = 30 * time.Minute
	defaultStopGrace         = 2 * time.Second
	stdinEOFGrace            = 300 * time.Millisecond
	maxStdoutLineBytes       = 8 * 1024 * 1024
)

// AdapterConfig configures an ACP v1 stdio subprocess adapter.
type AdapterConfig struct {
	Framework         domain.FrameworkID
	Command           string
	Args              []string
	ExtraEnv          map[string]string
	InitTimeout       time.Duration
	PromptIdleTimeout time.Duration
	StopGrace         time.Duration
}

type pendingRPC struct {
	method string
	respCh chan rpcResult
	touch  func()
}

type rpcResult struct {
	result json.RawMessage
	err    error
}

// Adapter implements domain.AgentRunner over standard ACP v1 JSON-RPC 2.0 stdio.
type Adapter struct {
	cfg AdapterConfig

	mu              sync.Mutex
	cmd             *exec.Cmd
	procGroup       *procGroupHandle
	stdin           io.WriteCloser
	waitCh          chan error
	status          domain.BotStatus
	pid             int
	sessionID       string
	currentModelID  string
	availableModels []domain.BotModelOption
	lastError       string
	skipPermissions bool
	logFn           func(domain.LogLevel, string)

	writeMu       sync.Mutex
	nextRPCID     int64
	pending       map[int64]*pendingRPC
	promptHandler func(domain.AgentEvent)
	promptBuf     strings.Builder
}

// NewAdapter constructs an ACP v1 runner instance.
func NewAdapter(cfg AdapterConfig) *Adapter {
	if cfg.InitTimeout <= 0 {
		cfg.InitTimeout = defaultInitTimeout
	}
	if cfg.PromptIdleTimeout <= 0 {
		cfg.PromptIdleTimeout = defaultPromptIdleTimeout
	}
	if cfg.StopGrace <= 0 {
		cfg.StopGrace = defaultStopGrace
	}
	return &Adapter{
		cfg:     cfg,
		status:  domain.BotStatusStopped,
		pending: make(map[int64]*pendingRPC),
	}
}

func (a *Adapter) Framework() domain.FrameworkID {
	return a.cfg.Framework
}

func (a *Adapter) Health() domain.RunnerHealth {
	a.mu.Lock()
	defer a.mu.Unlock()
	modelsCopy := make([]domain.BotModelOption, len(a.availableModels))
	copy(modelsCopy, a.availableModels)
	return domain.RunnerHealth{
		OK:              a.status == domain.BotStatusRunning,
		Status:          a.status,
		PID:             a.pid,
		SessionID:       a.sessionID,
		CurrentModelID:  a.currentModelID,
		AvailableModels: modelsCopy,
		LastError:       a.lastError,
	}
}

func (a *Adapter) emitLog(level domain.LogLevel, msg string) {
	a.mu.Lock()
	fn := a.logFn
	a.mu.Unlock()
	if fn != nil {
		fn(level, msg)
	}
}

func (a *Adapter) Start(ctx context.Context, opts domain.RunnerStartOptions) error {
	a.mu.Lock()
	if a.status == domain.BotStatusRunning && a.cmd != nil {
		a.mu.Unlock()
		return nil
	}
	a.status = domain.BotStatusStarting
	a.lastError = ""
	a.skipPermissions = opts.SkipPermissions
	a.logFn = opts.Log
	cmdName := strings.TrimSpace(a.cfg.Command)
	if cmdName == "" {
		cmdName = strings.TrimSpace(opts.Command)
	}
	args := append([]string(nil), a.cfg.Args...)
	if len(args) == 0 && len(opts.Args) > 0 {
		args = append([]string(nil), opts.Args...)
	}
	if a.cfg.Framework == domain.FrameworkAntigravity && opts.SkipPermissions {
		hasFlag := false
		for _, arg := range args {
			if arg == "--dangerously-skip-permissions" {
				hasFlag = true
				break
			}
		}
		if !hasFlag {
			args = append(args, "--dangerously-skip-permissions")
		}
	}
	a.mu.Unlock()

	resolvedPath, err := VerifyExecutable(cmdName)
	if err != nil {
		a.setStartFailed(err)
		return err
	}

	cmd := exec.Command(resolvedPath, args...)
	cmd.Dir = opts.WorkingDir
	cmd.Env = SealChildEnv(a.cfg.ExtraEnv)
	configureProcGroup(cmd)

	stdin, err := cmd.StdinPipe()
	if err != nil {
		a.setStartFailed(err)
		return fmt.Errorf("acp stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		a.setStartFailed(err)
		return fmt.Errorf("acp stdout pipe: %w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		_ = stdin.Close()
		a.setStartFailed(err)
		return fmt.Errorf("acp stderr pipe: %w", err)
	}

	a.emitLog(domain.LogInfo, fmt.Sprintf("[acp:%s] spawning %s %s (cwd=%s)", a.cfg.Framework, resolvedPath, strings.Join(args, " "), opts.WorkingDir))
	if err := cmd.Start(); err != nil {
		a.setStartFailed(err)
		return fmt.Errorf("spawn acp process: %w", err)
	}

	pg := attachProcGroup(cmd, func(msg string) {
		a.emitLog(domain.LogWarn, fmt.Sprintf("[acp:%s] %s", a.cfg.Framework, msg))
	})

	waitCh := make(chan error, 1)
	a.mu.Lock()
	a.cmd = cmd
	a.procGroup = pg
	a.stdin = stdin
	a.waitCh = waitCh
	a.pid = cmd.Process.Pid
	a.mu.Unlock()

	go a.pumpStdout(cmd, stdout)
	go a.pumpStderr(stderr)
	go a.watchExit(cmd, pg, waitCh)

	initCtx, cancelInit := context.WithTimeout(ctx, a.cfg.InitTimeout)
	defer cancelInit()

	if _, err := a.rpcCall(initCtx, "initialize", map[string]any{
		"protocolVersion":    1,
		"clientCapabilities": map[string]any{},
		"clientInfo": map[string]any{
			"name":    "hub-node",
			"version": buildinfo.Version,
		},
	}, false); err != nil {
		a.setStartFailed(err)
		_ = a.Stop(context.Background())
		return fmt.Errorf("acp initialize: %w", err)
	}

	mcpServers := formatMCPServers(opts.MCPServers)
	sessResp, err := a.initSession(initCtx, opts.WorkingDir, opts.ResumeSessionID, mcpServers)
	if err != nil {
		a.setStartFailed(err)
		_ = a.Stop(context.Background())
		return fmt.Errorf("acp session init: %w", err)
	}

	a.mu.Lock()
	if a.cmd != cmd {
		a.mu.Unlock()
		return errors.New("acp adapter stopped during startup")
	}
	if sessResp.SessionID != "" {
		a.sessionID = sessResp.SessionID
	} else {
		a.sessionID = opts.ResumeSessionID
	}
	if sessResp.Models != nil {
		if sessResp.Models.CurrentModelID != "" {
			a.currentModelID = sessResp.Models.CurrentModelID
		}
		if len(sessResp.Models.AvailableModels) > 0 {
			models := make([]domain.BotModelOption, 0, len(sessResp.Models.AvailableModels))
			for _, m := range sessResp.Models.AvailableModels {
				if strings.TrimSpace(m.ModelID) == "" {
					continue
				}
				name := strings.TrimSpace(m.Name)
				if name == "" {
					name = m.ModelID
				}
				models = append(models, domain.BotModelOption{ModelID: m.ModelID, Name: name})
			}
			a.availableModels = models
		}
	}
	currentModel := a.currentModelID
	sessionID := a.sessionID
	a.mu.Unlock()

	if desired := strings.TrimSpace(opts.Model); desired != "" && sessionID != "" && desired != currentModel {
		if _, setErr := a.rpcCall(initCtx, "session/set_model", map[string]any{
			"sessionId": sessionID,
			"modelId":   desired,
		}, false); setErr != nil {
			a.emitLog(domain.LogWarn, fmt.Sprintf("[acp:%s] set_model(%s) failed, keeping default: %v", a.cfg.Framework, desired, setErr))
		} else {
			a.mu.Lock()
			a.currentModelID = desired
			a.mu.Unlock()
		}
	}

	a.mu.Lock()
	if a.cmd != cmd {
		a.mu.Unlock()
		return errors.New("acp adapter stopped during startup")
	}
	a.status = domain.BotStatusRunning
	a.lastError = ""
	a.mu.Unlock()

	a.emitLog(domain.LogInfo, fmt.Sprintf("[acp:%s] ready (pid=%d, session=%s)", a.cfg.Framework, cmd.Process.Pid, sessionID))
	return nil
}

type acpSessionResponse struct {
	SessionID string `json:"sessionId"`
	Models    *struct {
		CurrentModelID  string `json:"currentModelId"`
		AvailableModels []struct {
			ModelID string `json:"modelId"`
			Name    string `json:"name"`
		} `json:"availableModels"`
	} `json:"models"`
}

func (a *Adapter) initSession(ctx context.Context, cwd, resumeID string, mcpServers []map[string]any) (acpSessionResponse, error) {
	if strings.TrimSpace(resumeID) != "" {
		for _, method := range []string{"session/load", "session/resume"} {
			raw, err := a.rpcCall(ctx, method, map[string]any{
				"sessionId":  resumeID,
				"cwd":        cwd,
				"mcpServers": mcpServers,
			}, false)
			if err == nil {
				var resp acpSessionResponse
				_ = json.Unmarshal(raw, &resp)
				if resp.SessionID == "" {
					resp.SessionID = resumeID
				}
				return resp, nil
			}
		}
		a.emitLog(domain.LogWarn, fmt.Sprintf("[acp:%s] failed to resume session %s, creating new session", a.cfg.Framework, resumeID))
	}

	raw, err := a.rpcCall(ctx, "session/new", map[string]any{
		"cwd":        cwd,
		"mcpServers": mcpServers,
	}, false)
	if err != nil {
		return acpSessionResponse{}, err
	}
	var resp acpSessionResponse
	if err := json.Unmarshal(raw, &resp); err != nil {
		return acpSessionResponse{}, fmt.Errorf("decode session/new response: %w", err)
	}
	if resp.SessionID == "" {
		return acpSessionResponse{}, errors.New("session/new returned empty sessionId")
	}
	return resp, nil
}

func formatMCPServers(specs []domain.NodeMcpServerSpec) []map[string]any {
	out := make([]map[string]any, 0, len(specs))
	for _, s := range specs {
		headers := make([]map[string]string, 0, len(s.Headers))
		for _, h := range s.Headers {
			headers = append(headers, map[string]string{
				"name":  h.Name,
				"value": h.Value,
			})
		}
		entry := map[string]any{
			"type":    "http",
			"name":    s.Name,
			"url":     s.URL,
			"headers": headers,
		}
		out = append(out, entry)
	}
	return out
}

func (a *Adapter) setStartFailed(err error) {
	a.mu.Lock()
	a.status = domain.BotStatusError
	a.lastError = err.Error()
	a.mu.Unlock()
	a.emitLog(domain.LogError, fmt.Sprintf("[acp:%s] start failed: %v", a.cfg.Framework, err))
}

func (a *Adapter) SendPrompt(ctx context.Context, input domain.PromptInput, onEvent func(domain.AgentEvent)) (domain.PromptResult, error) {
	a.mu.Lock()
	if a.cmd == nil || a.status != domain.BotStatusRunning || a.sessionID == "" {
		st := a.status
		a.mu.Unlock()
		return domain.PromptResult{}, fmt.Errorf("acp adapter not running (status=%s)", st)
	}
	sessionID := a.sessionID
	a.promptBuf.Reset()
	a.promptHandler = onEvent
	a.mu.Unlock()

	defer func() {
		a.mu.Lock()
		a.promptHandler = nil
		a.mu.Unlock()
	}()

	raw, err := a.rpcCall(ctx, "session/prompt", map[string]any{
		"sessionId": sessionID,
		"prompt": []map[string]any{
			{"type": "text", "text": input.Text},
		},
	}, true)

	if err != nil {
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			_ = a.Interrupt(context.Background())
		}
		return domain.PromptResult{}, err
	}

	var resp struct {
		StopReason string `json:"stopReason"`
		Output     string `json:"output"`
	}
	_ = json.Unmarshal(raw, &resp)

	a.mu.Lock()
	finalText := strings.TrimSpace(a.promptBuf.String())
	a.mu.Unlock()
	if finalText == "" && strings.TrimSpace(resp.Output) != "" {
		finalText = strings.TrimSpace(resp.Output)
	}

	return domain.PromptResult{
		FinalText:  finalText,
		SessionID:  sessionID,
		StopReason: resp.StopReason,
	}, nil
}

func (a *Adapter) Interrupt(_ context.Context) error {
	a.mu.Lock()
	sessionID := a.sessionID
	running := a.cmd != nil
	a.mu.Unlock()
	if !running || sessionID == "" {
		return nil
	}
	return a.writeJSON(map[string]any{
		"jsonrpc": "2.0",
		"method":  "session/cancel",
		"params": map[string]any{
			"sessionId": sessionID,
		},
	})
}

func (a *Adapter) SetModel(ctx context.Context, modelID string) error {
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" {
		return nil
	}
	a.mu.Lock()
	if a.cmd == nil || a.status != domain.BotStatusRunning || a.sessionID == "" {
		st := a.status
		a.mu.Unlock()
		return fmt.Errorf("acp adapter not running (status=%s)", st)
	}
	sessionID := a.sessionID
	a.mu.Unlock()

	callCtx, cancel := context.WithTimeout(ctx, a.cfg.InitTimeout)
	defer cancel()
	if _, err := a.rpcCall(callCtx, "session/set_model", map[string]any{
		"sessionId": sessionID,
		"modelId":   trimmed,
	}, false); err != nil {
		return err
	}
	a.mu.Lock()
	a.currentModelID = trimmed
	a.mu.Unlock()
	return nil
}

func (a *Adapter) Stop(_ context.Context) error {
	a.mu.Lock()
	cmd := a.cmd
	pg := a.procGroup
	stdin := a.stdin
	waitCh := a.waitCh
	a.cmd = nil
	a.procGroup = nil
	a.stdin = nil
	a.waitCh = nil
	a.pid = 0
	if a.status != domain.BotStatusError {
		a.status = domain.BotStatusStopped
	}
	a.mu.Unlock()

	a.rejectAllPending(errors.New("acp adapter stopped"))

	if cmd == nil {
		releaseProcGroup(pg)
		return nil
	}

	if stdin != nil {
		_ = stdin.Close()
	}

	// Give the child process a short window to exit cleanly on stdin EOF,
	// then always sweep the process group / Windows Job Object so orphaned grandchildren cannot survive.
	eofTimer := time.NewTimer(stdinEOFGrace)
	select {
	case <-waitCh:
	case <-eofTimer.C:
	}
	eofTimer.Stop()

	terminateProcessTree(cmd, pg, waitCh, a.cfg.StopGrace)
	return nil
}

// ── JSON-RPC Transport ──────────────────────────────────────────────────────

func (a *Adapter) writeJSON(payload map[string]any) error {
	data, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	data = append(data, '\n')

	a.writeMu.Lock()
	defer a.writeMu.Unlock()

	a.mu.Lock()
	stdin := a.stdin
	a.mu.Unlock()
	if stdin == nil {
		return errors.New("acp stdin is closed")
	}
	_, err = stdin.Write(data)
	return err
}

func (a *Adapter) rpcCall(ctx context.Context, method string, params map[string]any, slidingIdle bool) (json.RawMessage, error) {
	a.mu.Lock()
	a.nextRPCID++
	id := a.nextRPCID
	entry := &pendingRPC{
		method: method,
		respCh: make(chan rpcResult, 1),
	}

	var idleCh chan struct{}
	if slidingIdle {
		idleCh = make(chan struct{}, 1)
		entry.touch = func() {
			select {
			case idleCh <- struct{}{}:
			default:
			}
		}
	}
	a.pending[id] = entry
	a.mu.Unlock()

	cleanup := func() {
		a.mu.Lock()
		delete(a.pending, id)
		a.mu.Unlock()
	}

	if err := a.writeJSON(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"method":  method,
		"params":  params,
	}); err != nil {
		cleanup()
		return nil, err
	}

	if !slidingIdle {
		select {
		case res := <-entry.respCh:
			return res.result, res.err
		case <-ctx.Done():
			cleanup()
			return nil, ctx.Err()
		}
	}

	idleTimer := time.NewTimer(a.cfg.PromptIdleTimeout)
	defer idleTimer.Stop()
	for {
		select {
		case res := <-entry.respCh:
			return res.result, res.err
		case <-idleCh:
			if !idleTimer.Stop() {
				select {
				case <-idleTimer.C:
				default:
				}
			}
			idleTimer.Reset(a.cfg.PromptIdleTimeout)
		case <-idleTimer.C:
			cleanup()
			return nil, fmt.Errorf("acp rpc %s idle timeout after %s", method, a.cfg.PromptIdleTimeout)
		case <-ctx.Done():
			cleanup()
			return nil, ctx.Err()
		}
	}
}

func (a *Adapter) touchPending() {
	a.mu.Lock()
	for _, p := range a.pending {
		if p.touch != nil {
			p.touch()
		}
	}
	a.mu.Unlock()
}

func (a *Adapter) rejectAllPending(err error) {
	a.mu.Lock()
	pending := a.pending
	a.pending = make(map[int64]*pendingRPC)
	a.mu.Unlock()

	for _, p := range pending {
		select {
		case p.respCh <- rpcResult{err: err}:
		default:
		}
	}
}

func (a *Adapter) pumpStdout(cmd *exec.Cmd, r io.Reader) {
	reader := bufio.NewReaderSize(r, 64*1024)
	var lineBuf []byte
	discarding := false

	for {
		frag, isPrefix, err := reader.ReadLine()
		if len(frag) > 0 {
			if discarding {
				// drop fragments until newline terminates the oversized line
			} else if len(lineBuf)+len(frag) > maxStdoutLineBytes {
				a.emitLog(domain.LogError, fmt.Sprintf("[acp:%s] stdout line exceeded %d bytes; discarding", a.cfg.Framework, maxStdoutLineBytes))
				lineBuf = lineBuf[:0]
				discarding = true
			} else {
				lineBuf = append(lineBuf, frag...)
			}
		}

		if !isPrefix {
			if !discarding && len(lineBuf) > 0 {
				a.handleIncomingLine(string(lineBuf))
			}
			lineBuf = lineBuf[:0]
			discarding = false
		}

		if err != nil {
			if !errors.Is(err, io.EOF) {
				a.mu.Lock()
				stillActive := a.cmd == cmd
				a.mu.Unlock()
				if stillActive {
					a.emitLog(domain.LogWarn, fmt.Sprintf("[acp:%s] stdout read error: %v", a.cfg.Framework, err))
				}
			}
			return
		}
	}
}

func (a *Adapter) pumpStderr(r io.Reader) {
	reader := bufio.NewReaderSize(r, 16*1024)
	lastTouch := time.Time{}
	for {
		line, err := reader.ReadString('\n')
		if trimmed := strings.TrimSpace(line); trimmed != "" {
			if time.Since(lastTouch) >= 5*time.Second {
				lastTouch = time.Now()
				a.touchPending()
			}
			if len(trimmed) > 300 {
				trimmed = trimmed[:300]
			}
			a.emitLog(domain.LogDebug, fmt.Sprintf("[acp:%s:stderr] %s", a.cfg.Framework, trimmed))
		}
		if err != nil {
			return
		}
	}
}

func (a *Adapter) watchExit(cmd *exec.Cmd, pg *procGroupHandle, waitCh chan error) {
	err := cmd.Wait()
	releaseProcGroup(pg)
	waitCh <- err
	close(waitCh)

	a.mu.Lock()
	if a.cmd == cmd {
		a.cmd = nil
		a.procGroup = nil
		a.stdin = nil
		a.pid = 0
		if a.status == domain.BotStatusRunning || a.status == domain.BotStatusStarting {
			if err != nil {
				a.status = domain.BotStatusError
				a.lastError = fmt.Sprintf("acp process exited: %v", err)
			} else {
				a.status = domain.BotStatusStopped
			}
		}
	}
	a.mu.Unlock()

	if err != nil {
		a.rejectAllPending(fmt.Errorf("acp process exited: %w", err))
	} else {
		a.rejectAllPending(errors.New("acp process exited"))
	}
}

type jsonRPCEnvelope struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
	} `json:"error,omitempty"`
}

func (a *Adapter) handleIncomingLine(line string) {
	trimmed := strings.TrimSpace(line)
	if trimmed == "" {
		return
	}
	var msg jsonRPCEnvelope
	if err := json.Unmarshal([]byte(trimmed), &msg); err != nil {
		return
	}

	// Response to our RPC request
	if len(msg.ID) > 0 && msg.Method == "" {
		var id int64
		if err := json.Unmarshal(msg.ID, &id); err != nil {
			return
		}
		a.mu.Lock()
		p, ok := a.pending[id]
		if ok {
			delete(a.pending, id)
		}
		a.mu.Unlock()
		if !ok {
			return
		}
		if msg.Error != nil {
			p.respCh <- rpcResult{err: fmt.Errorf("acp %s error (%d): %s", p.method, msg.Error.Code, msg.Error.Message)}
		} else {
			p.respCh <- rpcResult{result: msg.Result}
		}
		return
	}

	switch msg.Method {
	case "session/update":
		a.touchPending()
		a.handleSessionUpdate(msg.Params)
	case "session/request_permission":
		a.touchPending()
		a.handlePermissionRequest(msg.ID, msg.Params)
	}
}

func (a *Adapter) handlePermissionRequest(rawID json.RawMessage, rawParams json.RawMessage) {
	if len(rawID) == 0 {
		return
	}
	var id any
	if err := json.Unmarshal(rawID, &id); err != nil {
		return
	}
	var params struct {
		Options []struct {
			OptionID string `json:"optionId"`
			Kind     string `json:"kind"`
		} `json:"options"`
		ToolCall *struct {
			Title      string `json:"title"`
			ToolCallID string `json:"toolCallId"`
		} `json:"toolCall"`
	}
	_ = json.Unmarshal(rawParams, &params)

	var allowOpt, denyOpt string
	for _, o := range params.Options {
		switch o.Kind {
		case "allow_once", "allow_always":
			if allowOpt == "" {
				allowOpt = o.OptionID
			}
		case "reject_once", "reject_always":
			if denyOpt == "" {
				denyOpt = o.OptionID
			}
		}
	}

	a.mu.Lock()
	autoAllow := a.skipPermissions
	a.mu.Unlock()

	toolLabel := "tool"
	if params.ToolCall != nil && strings.TrimSpace(params.ToolCall.Title) != "" {
		toolLabel = strings.TrimSpace(params.ToolCall.Title)
	}

	chosen := denyOpt
	if autoAllow {
		chosen = allowOpt
		a.emitLog(domain.LogDebug, fmt.Sprintf("[acp:%s] permission request (%s) -> auto-allowed", a.cfg.Framework, toolLabel))
	} else {
		a.emitLog(domain.LogWarn, fmt.Sprintf("[acp:%s] permission request (%s) -> denied (skipPermissions=false)", a.cfg.Framework, toolLabel))
	}

	var outcome map[string]any
	if chosen != "" {
		outcome = map[string]any{"outcome": "selected", "optionId": chosen}
	} else {
		outcome = map[string]any{"outcome": "cancelled"}
	}
	_ = a.writeJSON(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"result":  map[string]any{"outcome": outcome},
	})
}

func (a *Adapter) handleSessionUpdate(rawParams json.RawMessage) {
	if len(rawParams) == 0 {
		return
	}
	var wrapper struct {
		Update map[string]any `json:"update"`
	}
	_ = json.Unmarshal(rawParams, &wrapper)
	update := wrapper.Update
	if update == nil {
		_ = json.Unmarshal(rawParams, &update)
	}
	if update == nil {
		return
	}

	kind := firstString(update, "sessionUpdate", "type")
	switch kind {
	case "agent_message_chunk", "message_chunk":
		chunk := extractChunkText(update)
		if chunk == "" {
			return
		}
		a.mu.Lock()
		a.promptBuf.WriteString(chunk)
		handler := a.promptHandler
		a.mu.Unlock()
		if handler != nil {
			handler(domain.AgentEvent{Type: "delta", Text: chunk})
		}

	case "agent_thought_chunk", "thought_chunk":
		chunk := extractChunkText(update)
		if chunk == "" {
			return
		}
		a.mu.Lock()
		handler := a.promptHandler
		a.mu.Unlock()
		if handler != nil {
			handler(domain.AgentEvent{Type: "reasoning_delta", Text: chunk})
		}

	case "tool_call":
		toolID := firstString(update, "toolCallId", "id")
		toolName := firstString(update, "title", "name")
		if toolName == "" {
			toolName = "tool"
		}
		a.mu.Lock()
		handler := a.promptHandler
		a.mu.Unlock()
		if handler != nil {
			handler(domain.AgentEvent{Type: "tool_start", ToolID: toolID, ToolName: toolName})
		}

	case "tool_call_update":
		status := firstString(update, "status")
		if status == "completed" || status == "failed" {
			toolID := firstString(update, "toolCallId", "id")
			a.mu.Lock()
			handler := a.promptHandler
			a.mu.Unlock()
			if handler != nil {
				handler(domain.AgentEvent{Type: "tool_end", ToolID: toolID, OK: status == "completed"})
			}
		}

	case "available_models", "available_models_update":
		a.handleAvailableModelsUpdate(update)
	}
}

func (a *Adapter) handleAvailableModelsUpdate(update map[string]any) {
	rawModels := update["availableModels"]
	if rawModels == nil {
		rawModels = update["models"]
	}
	items, ok := rawModels.([]any)
	if !ok {
		return
	}
	parsed := make([]domain.BotModelOption, 0, len(items))
	for _, raw := range items {
		m, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		id := firstString(m, "modelId", "id")
		if id == "" {
			continue
		}
		name := firstString(m, "name")
		if name == "" {
			name = id
		}
		parsed = append(parsed, domain.BotModelOption{ModelID: id, Name: name})
	}
	cur := firstString(update, "currentModelId")

	a.mu.Lock()
	a.availableModels = parsed
	if cur != "" {
		a.currentModelID = cur
	}
	handler := a.promptHandler
	a.mu.Unlock()

	if handler != nil {
		handler(domain.AgentEvent{Type: "models_updated"})
	}
}

func firstString(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k].(string); ok && strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

func extractChunkText(update map[string]any) string {
	if content, ok := update["content"].(map[string]any); ok {
		if text, ok := content["text"].(string); ok {
			return text
		}
	}
	if text, ok := update["text"].(string); ok {
		return text
	}
	return ""
}
