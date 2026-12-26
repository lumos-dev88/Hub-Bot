package runtime

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	goruntime "runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/acp"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/buildinfo"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/doctor"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/gitclient"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/inspect"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/store"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/uplink"
)

type queuedTurn struct {
	turnID string
	text   string
}

type botSlot struct {
	mu               sync.Mutex
	lifecycleMu      sync.Mutex
	record           domain.NodeBotRecord
	runtime          domain.NodeBotRuntime
	runner           domain.AgentRunner
	turnCh           chan queuedTurn
	workerCtx        context.Context
	workerCancel     context.CancelFunc
	workerDone       chan struct{}
	startCancel      context.CancelFunc
	activeTurnID     string
	activeTurnCancel context.CancelFunc
	interruptedTurn  string
	gitMetaAt        time.Time
	deleting         bool
}

func (s *botSlot) viewLocked() domain.NodeBotView {
	rec := s.record
	if rec.Args != nil {
		rec.Args = append([]string(nil), rec.Args...)
	}
	if rec.MCPServers != nil {
		mcpCopy := make([]domain.NodeMcpServerSpec, len(rec.MCPServers))
		copy(mcpCopy, rec.MCPServers)
		rec.MCPServers = mcpCopy
	}
	rt := s.runtime
	if rt.AvailableModels != nil {
		rt.AvailableModels = append([]domain.BotModelOption(nil), rt.AvailableModels...)
	}
	if rt.GitDirtyCount != nil {
		v := *rt.GitDirtyCount
		rt.GitDirtyCount = &v
	}
	return domain.NodeBotView{
		Bot:     rec,
		Runtime: rt,
	}
}

// ManagerOptions configures the multi-Bot edge runtime manager.
type ManagerOptions struct {
	Store         *store.Store
	Logger        *Logger
	RunnerFactory domain.RunnerFactory
	DetectFn      func() []domain.DetectedFramework
	GitClient     gitclient.Client
	ListenAddr    string
	AutoStartBots bool
	UplinkOpts    *uplink.Options
}

// Manager owns node configuration, N independent Bot slots, event fan-out, and optional federation uplink.
type Manager struct {
	store         *store.Store
	logger        *Logger
	runnerFactory domain.RunnerFactory
	detectFn      func() []domain.DetectedFramework
	gitClient      gitclient.Client
	inspector      *inspect.Inspector
	listenAddr     string
	localMcpSecret string
	startedAt      time.Time

	mu      sync.RWMutex
	nodeCfg domain.NodeConfig
	slots   map[string]*botSlot

	subMu      sync.RWMutex
	nextSubID  uint64
	nodeSubs   map[uint64]func(domain.NodeEvent)
	botSubs    map[string]map[uint64]func(domain.BotStreamEvent)
	unsubLog   func()
	uplink     *uplink.Client
	rootCtx    context.Context
	rootCancel context.CancelFunc
}

func NewManager(opts ManagerOptions) (*Manager, error) {
	if opts.Store == nil {
		return nil, errors.New("store is required")
	}
	logger := opts.Logger
	if logger == nil {
		logger = NewLogger(LoggerOptions{FilePath: opts.Store.LogFilePath()})
	}
	runnerFactory := opts.RunnerFactory
	if runnerFactory == nil {
		runnerFactory = acp.NewRunnerFactory()
	}
	detectFn := opts.DetectFn
	if detectFn == nil {
		detectFn = acp.DetectFrameworks
	}
	gc := opts.GitClient
	if gc == nil {
		gc = gitclient.NewClient("")
	}
	ins := inspect.New(gc)
	nodeCfg, err := opts.Store.LoadOrInitNodeConfig()
	if err != nil {
		return nil, fmt.Errorf("load node config: %w", err)
	}

	rootCtx, rootCancel := context.WithCancel(context.Background())
	m := &Manager{
		store:          opts.Store,
		logger:         logger,
		runnerFactory:  runnerFactory,
		detectFn:       detectFn,
		gitClient:      gc,
		inspector:      ins,
		listenAddr:     opts.ListenAddr,
		localMcpSecret: generateLocalMCPSecret(),
		startedAt:      time.Now().UTC(),
		nodeCfg:       nodeCfg,
		slots:         make(map[string]*botSlot),
		nodeSubs:      make(map[uint64]func(domain.NodeEvent)),
		botSubs:       make(map[string]map[uint64]func(domain.BotStreamEvent)),
		rootCtx:       rootCtx,
		rootCancel:    rootCancel,
	}

	m.unsubLog = m.logger.Subscribe(func(entry domain.NodeLogEntry) {
		e := entry
		m.emitNodeEvent(domain.NodeEvent{
			Type:  "log_entry",
			TS:    e.TS,
			BotID: e.BotID,
			Log:   &e,
		})
	})

	uplinkOpts := uplink.Options{
		InitialConfig: nodeCfg.HubUplink,
		HelloProvider: m.buildHelloPayload,
		Handler:       m,
		OnStatusChange: func(_ domain.HubUplinkView) {
			m.emitNodeEvent(domain.NodeEvent{
				Type: "node_updated",
				TS:   nowISO(),
			})
		},
		Log: func(level domain.LogLevel, msg string) {
			m.logger.Log(level, "uplink", "", msg)
		},
	}
	if opts.UplinkOpts != nil {
		if opts.UplinkOpts.HeartbeatInterval > 0 {
			uplinkOpts.HeartbeatInterval = opts.UplinkOpts.HeartbeatInterval
		}
		if opts.UplinkOpts.InitialBackoff > 0 {
			uplinkOpts.InitialBackoff = opts.UplinkOpts.InitialBackoff
		}
		if opts.UplinkOpts.MaxBackoff > 0 {
			uplinkOpts.MaxBackoff = opts.UplinkOpts.MaxBackoff
		}
	}
	m.uplink = uplink.NewClient(uplinkOpts)

	persistedBots, err := opts.Store.ListBots()
	if err != nil {
		m.Shutdown(context.Background())
		return nil, fmt.Errorf("load persisted bots: %w", err)
	}
	for _, rec := range persistedBots {
		slot := m.registerSlotLocked(rec)
		if opts.AutoStartBots && rec.Enabled {
			go m.startSlotAsync(slot)
		}
	}

	m.uplink.Start(rootCtx)
	return m, nil
}

func (m *Manager) registerSlotLocked(rec domain.NodeBotRecord) *botSlot {
	wCtx, wCancel := context.WithCancel(m.rootCtx)
	slot := &botSlot{
		record: rec,
		runtime: domain.NodeBotRuntime{
			Status:    domain.BotStatusStopped,
			UpdatedAt: nowISO(),
		},
		turnCh:       make(chan queuedTurn, 64),
		workerCtx:    wCtx,
		workerCancel: wCancel,
		workerDone:   make(chan struct{}),
	}
	m.slots[rec.ID] = slot
	go m.runSlotWorker(slot)
	return slot
}

func (m *Manager) Logger() *Logger {
	return m.logger
}

// LocalMCPSecret returns the ephemeral per-process 32-byte hex secret authenticating
// local ACP subprocesses calling /mcp/bots/{botId}. Never persisted to disk or logged.
func (m *Manager) LocalMCPSecret() string {
	return m.localMcpSecret
}

// ProxyMCPRequest forwards a local MCP HTTP request through the outbound /ws/node tunnel.
func (m *Manager) ProxyMCPRequest(ctx context.Context, botID string, method string, body json.RawMessage) (int, json.RawMessage, error) {
	if m.uplink == nil {
		return 0, nil, uplink.ErrUplinkOffline
	}
	return m.uplink.SendMCPRequest(ctx, botID, method, body)
}

func generateLocalMCPSecret() string {
	var buf [32]byte
	if _, err := rand.Read(buf[:]); err != nil {
		panic("failed to generate localMcpSecret: " + err.Error())
	}
	return hex.EncodeToString(buf[:])
}

func (m *Manager) QueryLogs(limit int, botID string, level string) []domain.NodeLogEntry {
	return m.logger.Query(limit, botID, level)
}

var _ uplink.CommandHandler = (*Manager)(nil)

// Shutdown stops uplink and all running Bot runners cleanly.
func (m *Manager) Shutdown(ctx context.Context) {
	if m.unsubLog != nil {
		m.unsubLog()
		m.unsubLog = nil
	}
	if m.uplink != nil {
		m.uplink.Stop()
	}

	m.mu.RLock()
	slots := make([]*botSlot, 0, len(m.slots))
	for _, s := range m.slots {
		slots = append(slots, s)
	}
	m.mu.RUnlock()

	var wg sync.WaitGroup
	for _, slot := range slots {
		wg.Add(1)
		go func(s *botSlot) {
			defer wg.Done()
			s.workerCancel()
			_ = m.stopSlot(ctx, s)
			<-s.workerDone
		}(slot)
	}
	wg.Wait()
	m.rootCancel()
}

// ── Node Info & Config ──────────────────────────────────────────────────────

func (m *Manager) HealthInfo() domain.HealthInfo {
	m.mu.RLock()
	nodeID := m.nodeCfg.NodeID
	m.mu.RUnlock()
	host, _ := os.Hostname()
	return domain.HealthInfo{
		Status:    "ok",
		Version:   buildinfo.Version,
		NodeID:    nodeID,
		Hostname:  host,
		OS:        goruntime.GOOS,
		Arch:      goruntime.GOARCH,
		UptimeSec: int64(time.Since(m.startedAt).Seconds()),
	}
}

func (m *Manager) NodeInfo() domain.NodeInfo {
	m.mu.RLock()
	cfg := m.nodeCfg
	slots := make([]*botSlot, 0, len(m.slots))
	for _, s := range m.slots {
		slots = append(slots, s)
	}
	m.mu.RUnlock()

	running := 0
	for _, s := range slots {
		m.syncSlotHealth(s)
		s.mu.Lock()
		if s.runtime.Status == domain.BotStatusRunning {
			running++
		}
		s.mu.Unlock()
	}
	host, _ := os.Hostname()
	engineInfo := m.gitClient.EngineInfo()
	return domain.NodeInfo{
		NodeID:     cfg.NodeID,
		Name:       cfg.Name,
		Hostname:   host,
		OS:         goruntime.GOOS,
		Arch:       goruntime.GOARCH,
		Version:    buildinfo.Version,
		ListenAddr: m.listenAddr,
		DataDir:    m.store.DataDir(),
		UptimeSec:  int64(time.Since(m.startedAt).Seconds()),
		BotStats: domain.NodeBotStats{
			Total:   len(slots),
			Running: running,
		},
		HubUplink:          m.uplink.View(),
		DetectedFrameworks: m.detectFn(),
		GitEngine:          &engineInfo,
	}
}

// Diagnostics runs the 4 read-only node connectivity/safety checks and returns a strictly sanitized report.
func (m *Manager) Diagnostics(extraSecrets ...string) domain.NodeDoctorReport {
	info := m.NodeInfo()
	auth := m.currentGitAuth()
	secrets := make([]string, 0, len(extraSecrets)+2)
	if m.localMcpSecret != "" {
		secrets = append(secrets, m.localMcpSecret)
	}
	if auth.NodeToken != "" {
		secrets = append(secrets, auth.NodeToken)
	}
	secrets = append(secrets, extraSecrets...)

	var engineInfo domain.GitEngineInfo
	if info.GitEngine != nil {
		engineInfo = *info.GitEngine
	}

	return doctor.Run(doctor.Input{
		NodeID:             info.NodeID,
		Name:               info.Name,
		Version:            info.Version,
		OS:                 info.OS,
		Arch:               info.Arch,
		ListenAddr:         info.ListenAddr,
		LocalMCPSecretSet:  m.localMcpSecret != "",
		Uplink:             info.HubUplink,
		GitEngine:          engineInfo,
		DetectedFrameworks: info.DetectedFrameworks,
		Bots:               m.ListBots(),
		KnownSecrets:       secrets,
	})
}

func (m *Manager) buildHelloPayload() uplink.HelloPayload {
	m.mu.RLock()
	cfg := m.nodeCfg
	m.mu.RUnlock()
	host, _ := os.Hostname()
	engineInfo := m.gitClient.EngineInfo()
	return uplink.HelloPayload{
		Type:               "node_hello",
		NodeID:             cfg.NodeID,
		Name:               cfg.Name,
		Hostname:           host,
		OS:                 goruntime.GOOS,
		Arch:               goruntime.GOARCH,
		Version:            buildinfo.Version,
		Bots:               m.ListBots(),
		DetectedFrameworks: m.detectFn(),
		GitEngine:          &engineInfo,
		TS:                 nowISO(),
	}
}

func (m *Manager) UpdateNodeConfig(patch domain.NodeConfigPatch) (domain.NodeInfo, error) {
	m.mu.Lock()
	next := m.nodeCfg

	if patch.Name != nil {
		trimmed := strings.TrimSpace(*patch.Name)
		if trimmed == "" {
			m.mu.Unlock()
			return domain.NodeInfo{}, domain.ValidationError("node name cannot be empty", map[string]any{"field": "name"})
		}
		next.Name = trimmed
	}

	uplinkChanged := false
	if patch.HubUplink != nil {
		if patch.HubUplink.Enabled != nil {
			next.HubUplink.Enabled = *patch.HubUplink.Enabled
			uplinkChanged = true
		}
		if patch.HubUplink.HubURL != nil {
			trimmedURL := strings.TrimSpace(*patch.HubUplink.HubURL)
			if trimmedURL != "" {
				if _, err := uplink.NormalizeUplinkURL(trimmedURL); err != nil {
					m.mu.Unlock()
					return domain.NodeInfo{}, domain.ValidationError(err.Error(), map[string]any{"field": "hubUplink.hubUrl"})
				}
			}
			next.HubUplink.HubURL = trimmedURL
			uplinkChanged = true
		}
		if patch.HubUplink.NodeToken.Set {
			if patch.HubUplink.NodeToken.Null || strings.TrimSpace(patch.HubUplink.NodeToken.Value) == "" {
				next.HubUplink.NodeToken = ""
			} else {
				next.HubUplink.NodeToken = strings.TrimSpace(patch.HubUplink.NodeToken.Value)
			}
			uplinkChanged = true
		}
	}

	if err := m.store.SaveNodeConfig(next); err != nil {
		m.mu.Unlock()
		return domain.NodeInfo{}, domain.InternalError("failed to save node config", err)
	}
	m.nodeCfg = next
	m.mu.Unlock()

	if uplinkChanged {
		m.uplink.UpdateConfig(next.HubUplink)
	}
	m.logger.Info("node", "", fmt.Sprintf("updated node config (name=%s, uplinkEnabled=%v)", next.Name, next.HubUplink.Enabled))
	m.emitNodeEvent(domain.NodeEvent{
		Type: "node_updated",
		TS:   nowISO(),
	})
	return m.NodeInfo(), nil
}

func (m *Manager) ReconnectUplink() domain.UplinkStatus {
	status := m.uplink.Reconnect()
	m.logger.Info("uplink", "", fmt.Sprintf("manual reconnect requested (status=%s)", status))
	return status
}

// ── Bot CRUD ────────────────────────────────────────────────────────────────

func (m *Manager) ListBots() []domain.NodeBotView {
	m.mu.RLock()
	slots := make([]*botSlot, 0, len(m.slots))
	for _, s := range m.slots {
		slots = append(slots, s)
	}
	m.mu.RUnlock()

	views := make([]domain.NodeBotView, 0, len(slots))
	for _, s := range slots {
		m.syncSlotHealth(s)
		m.refreshSlotGitMetaBestEffort(s, false)
		s.mu.Lock()
		views = append(views, s.viewLocked())
		s.mu.Unlock()
	}
	sort.Slice(views, func(i, j int) bool {
		if views[i].Bot.CreatedAt == views[j].Bot.CreatedAt {
			return views[i].Bot.ID < views[j].Bot.ID
		}
		return views[i].Bot.CreatedAt < views[j].Bot.CreatedAt
	})
	return views
}

func (m *Manager) GetBot(botID string) (domain.NodeBotView, error) {
	slot, err := m.getSlot(botID)
	if err != nil {
		return domain.NodeBotView{}, err
	}
	m.syncSlotHealth(slot)
	m.refreshSlotGitMetaBestEffort(slot, false)
	slot.mu.Lock()
	defer slot.mu.Unlock()
	return slot.viewLocked(), nil
}

func (m *Manager) CreateBot(req domain.CreateBotRequest) (domain.NodeBotView, error) {
	name := strings.TrimSpace(req.Name)
	if name == "" {
		return domain.NodeBotView{}, domain.ValidationError("bot name is required", map[string]any{"field": "name"})
	}
	if !req.Framework.Valid() {
		return domain.NodeBotView{}, domain.ValidationError("invalid framework (expected antigravity, opencode, or custom)", map[string]any{"field": "framework"})
	}
	command := strings.TrimSpace(req.Command)
	if req.Framework == domain.FrameworkCustom && command == "" {
		return domain.NodeBotView{}, domain.ValidationError("command is required for custom framework", map[string]any{"field": "command"})
	}
	workingDir, err := validateWorkingDir(req.WorkingDir)
	if err != nil {
		return domain.NodeBotView{}, err
	}
	if err := validateMCPServers(req.MCPServers); err != nil {
		return domain.NodeBotView{}, err
	}

	enabled := true
	if req.Enabled != nil {
		enabled = *req.Enabled
	}
	skipPermissions := true
	if req.SkipPermissions != nil {
		skipPermissions = *req.SkipPermissions
	}

	now := nowISO()
	rec := domain.NodeBotRecord{
		ID:              store.NewID("nbot"),
		Name:            name,
		Description:     strings.TrimSpace(req.Description),
		Framework:       req.Framework,
		Command:         command,
		Args:            append([]string(nil), req.Args...),
		WorkingDir:      workingDir,
		Model:           strings.TrimSpace(req.Model),
		SkipPermissions: &skipPermissions,
		Enabled:         enabled,
		MCPServers:      copyMCPServers(req.MCPServers),
		CreatedAt:       now,
		UpdatedAt:       now,
	}

	if err := m.store.SaveBot(rec); err != nil {
		return domain.NodeBotView{}, domain.InternalError("failed to persist bot", err)
	}

	m.mu.Lock()
	slot := m.registerSlotLocked(rec)
	m.mu.Unlock()

	slot.mu.Lock()
	view := slot.viewLocked()
	slot.mu.Unlock()

	m.logger.Info("runtime", rec.ID, fmt.Sprintf("created bot %q (framework=%s, cwd=%s)", rec.Name, rec.Framework, rec.WorkingDir))
	m.emitBotUpdated(view)

	if rec.Enabled {
		go m.startSlotAsync(slot)
	}

	return view, nil
}

func (m *Manager) UpdateBot(ctx context.Context, botID string, req domain.UpdateBotRequest) (domain.NodeBotView, error) {
	slot, err := m.getSlot(botID)
	if err != nil {
		return domain.NodeBotView{}, err
	}

	slot.mu.Lock()
	next := slot.record
	if req.Name != nil {
		trimmed := strings.TrimSpace(*req.Name)
		if trimmed == "" {
			slot.mu.Unlock()
			return domain.NodeBotView{}, domain.ValidationError("bot name cannot be empty", map[string]any{"field": "name"})
		}
		next.Name = trimmed
	}
	if req.Description != nil {
		next.Description = strings.TrimSpace(*req.Description)
	}
	if req.Framework != nil {
		if !req.Framework.Valid() {
			slot.mu.Unlock()
			return domain.NodeBotView{}, domain.ValidationError("invalid framework", map[string]any{"field": "framework"})
		}
		next.Framework = *req.Framework
	}
	if req.Command != nil {
		next.Command = strings.TrimSpace(*req.Command)
	}
	if req.Args != nil {
		next.Args = append([]string(nil), (*req.Args)...)
	}
	if req.WorkingDir != nil {
		wd, vErr := validateWorkingDir(*req.WorkingDir)
		if vErr != nil {
			slot.mu.Unlock()
			return domain.NodeBotView{}, vErr
		}
		next.WorkingDir = wd
	}
	modelChanged := false
	if req.Model != nil {
		newModel := strings.TrimSpace(*req.Model)
		if newModel != next.Model {
			modelChanged = true
		}
		next.Model = newModel
	}
	if req.SkipPermissions != nil {
		v := *req.SkipPermissions
		next.SkipPermissions = &v
	}
	if req.Enabled != nil {
		next.Enabled = *req.Enabled
	}
	if req.MCPServers != nil {
		if vErr := validateMCPServers(*req.MCPServers); vErr != nil {
			slot.mu.Unlock()
			return domain.NodeBotView{}, vErr
		}
		next.MCPServers = copyMCPServers(*req.MCPServers)
	}

	if next.Framework == domain.FrameworkCustom && strings.TrimSpace(next.Command) == "" {
		slot.mu.Unlock()
		return domain.NodeBotView{}, domain.ValidationError("command is required for custom framework", map[string]any{"field": "command"})
	}

	next.UpdatedAt = nowISO()
	if err := m.store.SaveBot(next); err != nil {
		slot.mu.Unlock()
		return domain.NodeBotView{}, domain.InternalError("failed to save bot", err)
	}
	slot.record = next
	runner := slot.runner
	running := slot.runtime.Status == domain.BotStatusRunning
	slot.mu.Unlock()

	if !next.Enabled && running {
		_ = m.stopSlot(ctx, slot)
	} else if modelChanged && running && runner != nil && next.Model != "" {
		if setErr := runner.SetModel(ctx, next.Model); setErr != nil {
			m.logger.Warn("runtime", botID, fmt.Sprintf("live set_model(%s) failed: %v", next.Model, setErr))
		} else {
			slot.mu.Lock()
			slot.runtime.CurrentModelID = next.Model
			slot.runtime.UpdatedAt = nowISO()
			slot.mu.Unlock()
		}
	}

	slot.mu.Lock()
	view := slot.viewLocked()
	slot.mu.Unlock()

	m.logger.Info("runtime", botID, fmt.Sprintf("updated bot %q", next.Name))
	m.emitBotUpdated(view)
	return view, nil
}

func (m *Manager) DeleteBot(ctx context.Context, botID string) error {
	m.mu.Lock()
	slot, ok := m.slots[botID]
	if !ok {
		m.mu.Unlock()
		return domain.NotFoundError(fmt.Sprintf("bot %s not found", botID))
	}
	delete(m.slots, botID)
	m.mu.Unlock()

	slot.mu.Lock()
	slot.deleting = true
	cancelTurn := slot.activeTurnCancel
	slot.mu.Unlock()

	if cancelTurn != nil {
		cancelTurn()
	}
	slot.workerCancel()
	_ = m.stopSlot(ctx, slot)
	<-slot.workerDone

	if err := m.store.DeleteBot(botID); err != nil {
		return domain.InternalError("failed to delete bot storage", err)
	}
	m.logger.Info("runtime", botID, "deleted bot and cleaned up storage")
	m.emitNodeEvent(domain.NodeEvent{
		Type:  "node_updated",
		TS:    nowISO(),
		BotID: botID,
	})
	return nil
}

// ── Lifecycle Controls ──────────────────────────────────────────────────────

func (m *Manager) StartBot(ctx context.Context, botID string) (domain.NodeBotView, error) {
	slot, err := m.getSlot(botID)
	if err != nil {
		return domain.NodeBotView{}, err
	}
	if err := m.startSlot(ctx, slot); err != nil {
		return domain.NodeBotView{}, domain.BotStartError(err.Error(), err)
	}
	slot.mu.Lock()
	view := slot.viewLocked()
	slot.mu.Unlock()
	return view, nil
}

func (m *Manager) StopBot(ctx context.Context, botID string) (domain.NodeBotView, error) {
	slot, err := m.getSlot(botID)
	if err != nil {
		return domain.NodeBotView{}, err
	}
	if err := m.stopSlot(ctx, slot); err != nil {
		return domain.NodeBotView{}, domain.InternalError("failed to stop bot", err)
	}
	slot.mu.Lock()
	view := slot.viewLocked()
	slot.mu.Unlock()
	return view, nil
}

func (m *Manager) RestartBot(ctx context.Context, botID string) (domain.NodeBotView, error) {
	slot, err := m.getSlot(botID)
	if err != nil {
		return domain.NodeBotView{}, err
	}
	_ = m.stopSlot(ctx, slot)
	if err := m.startSlot(ctx, slot); err != nil {
		return domain.NodeBotView{}, domain.BotStartError(err.Error(), err)
	}
	slot.mu.Lock()
	view := slot.viewLocked()
	slot.mu.Unlock()
	return view, nil
}

func (m *Manager) InterruptBot(ctx context.Context, botID string) (bool, error) {
	slot, err := m.getSlot(botID)
	if err != nil {
		return false, err
	}
	slot.mu.Lock()
	activeID := slot.activeTurnID
	cancel := slot.activeTurnCancel
	runner := slot.runner
	if activeID != "" {
		slot.interruptedTurn = activeID
	}
	slot.mu.Unlock()

	if activeID == "" {
		return false, nil
	}
	if runner != nil {
		_ = runner.Interrupt(ctx)
	}
	if cancel != nil {
		cancel()
	}
	m.logger.Info("runtime", botID, fmt.Sprintf("interrupted turn %s", activeID))
	return true, nil
}

func (m *Manager) startSlotAsync(slot *botSlot) {
	ctx, cancel := context.WithTimeout(m.rootCtx, 30*time.Second)
	defer cancel()
	_ = m.startSlot(ctx, slot)
}

func (m *Manager) startSlot(ctx context.Context, slot *botSlot) error {
	slot.lifecycleMu.Lock()
	defer slot.lifecycleMu.Unlock()

	m.syncSlotHealth(slot)

	startCtx, cancelStart := context.WithCancel(ctx)
	defer cancelStart()

	slot.mu.Lock()
	if slot.deleting {
		slot.mu.Unlock()
		return errors.New("bot is being deleted")
	}
	if slot.runner != nil && slot.runtime.Status == domain.BotStatusRunning {
		slot.mu.Unlock()
		return nil
	}
	rec := slot.record
	prevSessionID := slot.runtime.SessionID
	slot.startCancel = cancelStart
	slot.runtime.Status = domain.BotStatusStarting
	slot.runtime.LastError = ""
	slot.runtime.UpdatedAt = nowISO()
	startingView := slot.viewLocked()
	slot.mu.Unlock()

	defer func() {
		slot.mu.Lock()
		slot.startCancel = nil
		slot.mu.Unlock()
	}()

	m.emitBotUpdated(startingView)

	runner, err := m.runnerFactory(rec)
	if err != nil {
		m.markSlotError(slot, err)
		return err
	}

	startOpts := domain.RunnerStartOptions{
		BotID:           rec.ID,
		Framework:       rec.Framework,
		Command:         rec.Command,
		Args:            append([]string(nil), rec.Args...),
		WorkingDir:      rec.WorkingDir,
		Model:           rec.Model,
		SkipPermissions: rec.EffectiveSkipPermissions(),
		ResumeSessionID: prevSessionID,
		MCPServers:      resolveRuntimeMCPServers(rec.MCPServers, m.listenAddr, m.localMcpSecret, m.currentGitAuth(), m.logger, rec.ID),
		Log: func(level domain.LogLevel, msg string) {
			m.logger.Log(level, "acp", rec.ID, msg)
		},
	}

	if err := runner.Start(startCtx, startOpts); err != nil {
		m.markSlotError(slot, err)
		return err
	}

	health := runner.Health()
	slot.mu.Lock()
	if slot.deleting {
		slot.mu.Unlock()
		_ = runner.Stop(context.Background())
		return errors.New("bot deleted during startup")
	}
	slot.runner = runner
	slot.runtime.Status = domain.BotStatusRunning
	slot.runtime.PID = health.PID
	slot.runtime.SessionID = health.SessionID
	slot.runtime.CurrentModelID = health.CurrentModelID
	slot.runtime.AvailableModels = health.AvailableModels
	slot.runtime.LastError = ""
	slot.runtime.UpdatedAt = nowISO()
	runningView := slot.viewLocked()
	slot.mu.Unlock()

	m.logger.Info("runtime", rec.ID, fmt.Sprintf("bot %q started (pid=%d, session=%s)", rec.Name, health.PID, health.SessionID))
	m.emitBotUpdated(runningView)
	return nil
}

// syncSlotHealth reconciles slot runtime state if an underlying runner exited unexpectedly while idle.
func (m *Manager) syncSlotHealth(slot *botSlot) {
	slot.mu.Lock()
	runner := slot.runner
	status := slot.runtime.Status
	slot.mu.Unlock()

	if runner == nil || status != domain.BotStatusRunning {
		return
	}
	health := runner.Health()
	if health.OK {
		return
	}

	var updatedView *domain.NodeBotView
	slot.mu.Lock()
	if slot.runner == runner && slot.runtime.Status == domain.BotStatusRunning {
		slot.runner = nil
		if health.Status == domain.BotStatusError {
			slot.runtime.Status = domain.BotStatusError
			slot.runtime.LastError = health.LastError
		} else {
			slot.runtime.Status = domain.BotStatusStopped
		}
		slot.runtime.PID = 0
		slot.runtime.UpdatedAt = nowISO()
		if !slot.deleting {
			v := slot.viewLocked()
			updatedView = &v
		}
	}
	slot.mu.Unlock()

	if updatedView != nil {
		m.emitBotUpdated(*updatedView)
	}
}

func (m *Manager) markSlotError(slot *botSlot, err error) {
	slot.mu.Lock()
	slot.runtime.Status = domain.BotStatusError
	slot.runtime.PID = 0
	slot.runtime.LastError = err.Error()
	slot.runtime.UpdatedAt = nowISO()
	view := slot.viewLocked()
	slot.mu.Unlock()
	m.emitBotUpdated(view)
}

func (m *Manager) stopSlot(ctx context.Context, slot *botSlot) error {
	slot.mu.Lock()
	cancelStart := slot.startCancel
	cancelTurn := slot.activeTurnCancel
	if slot.activeTurnID != "" {
		slot.interruptedTurn = slot.activeTurnID
	}
	slot.mu.Unlock()

	if cancelStart != nil {
		cancelStart()
	}
	if cancelTurn != nil {
		cancelTurn()
	}

	slot.lifecycleMu.Lock()
	defer slot.lifecycleMu.Unlock()

	slot.mu.Lock()
	runner := slot.runner
	slot.runner = nil
	slot.mu.Unlock()

	var stopErr error
	if runner != nil {
		stopErr = runner.Stop(ctx)
	}

	slot.mu.Lock()
	slot.runtime.Status = domain.BotStatusStopped
	slot.runtime.PID = 0
	slot.runtime.UpdatedAt = nowISO()
	view := slot.viewLocked()
	deleting := slot.deleting
	slot.mu.Unlock()

	if !deleting {
		m.logger.Info("runtime", view.Bot.ID, fmt.Sprintf("bot %q stopped", view.Bot.Name))
		m.emitBotUpdated(view)
	}
	return stopErr
}

// ── Messaging & Serial Turn Queue ───────────────────────────────────────────

func (m *Manager) GetMessages(botID string, limit int) ([]domain.NodeChatMessage, error) {
	if _, err := m.getSlot(botID); err != nil {
		return nil, err
	}
	msgs, err := m.store.ReadMessages(botID, limit)
	if err != nil {
		return nil, domain.InternalError("failed to read messages", err)
	}
	return msgs, nil
}

func (m *Manager) EnqueuePrompt(botID string, text string) (string, error) {
	trimmed := strings.TrimSpace(text)
	if trimmed == "" {
		return "", domain.ValidationError("prompt text is required", map[string]any{"field": "text"})
	}
	slot, err := m.getSlot(botID)
	if err != nil {
		return "", err
	}

	turnID := store.NewID("turn")
	userMsg := domain.NodeChatMessage{
		ID:     store.NewID("msg"),
		BotID:  botID,
		Role:   "user",
		Text:   trimmed,
		Status: "done",
		TS:     nowISO(),
	}
	if err := m.store.AppendMessage(botID, userMsg); err != nil {
		return "", domain.InternalError("failed to persist user message", err)
	}

	slot.mu.Lock()
	if slot.deleting {
		slot.mu.Unlock()
		return "", domain.NotFoundError(fmt.Sprintf("bot %s not found", botID))
	}
	slot.runtime.ActiveTurns++
	slot.runtime.UpdatedAt = nowISO()
	view := slot.viewLocked()
	slot.mu.Unlock()

	select {
	case slot.turnCh <- queuedTurn{turnID: turnID, text: trimmed}:
		m.emitBotUpdated(view)
		return turnID, nil
	default:
		slot.mu.Lock()
		if slot.runtime.ActiveTurns > 0 {
			slot.runtime.ActiveTurns--
		}
		slot.mu.Unlock()
		return "", domain.ConflictError("bot turn queue is full")
	}
}

func (m *Manager) runSlotWorker(slot *botSlot) {
	defer close(slot.workerDone)
	for {
		select {
		case <-slot.workerCtx.Done():
			return
		case turn := <-slot.turnCh:
			m.executeTurn(slot, turn)
		}
	}
}

func (m *Manager) executeTurn(slot *botSlot, turn queuedTurn) {
	botID := slot.record.ID
	turnCtx, cancelTurn := context.WithCancel(slot.workerCtx)

	slot.mu.Lock()
	slot.activeTurnID = turn.turnID
	slot.activeTurnCancel = cancelTurn
	slot.interruptedTurn = ""
	slot.mu.Unlock()

	defer func() {
		cancelTurn()
		slot.mu.Lock()
		slot.activeTurnID = ""
		slot.activeTurnCancel = nil
		if slot.runtime.ActiveTurns > 0 {
			slot.runtime.ActiveTurns--
		}
		slot.runtime.UpdatedAt = nowISO()
		view := slot.viewLocked()
		deleting := slot.deleting
		slot.mu.Unlock()
		if !deleting {
			m.emitBotUpdated(view)
		}
	}()

	m.emitBotEvent(botID, domain.BotStreamEvent{
		Type:   "turn_start",
		TurnID: turn.turnID,
		TS:     nowISO(),
	})

	// Auto-start runner on demand if currently stopped, errored, or exited while idle.
	m.syncSlotHealth(slot)
	slot.mu.Lock()
	needStart := slot.runner == nil || slot.runtime.Status != domain.BotStatusRunning
	slot.mu.Unlock()
	if needStart {
		if err := m.startSlot(turnCtx, slot); err != nil {
			m.finishTurnWithError(botID, turn.turnID, "", "", nil, err)
			return
		}
	}

	slot.mu.Lock()
	runner := slot.runner
	slot.mu.Unlock()
	if runner == nil {
		m.finishTurnWithError(botID, turn.turnID, "", "", nil, errors.New("bot runner unavailable"))
		return
	}

	var (
		accMu     sync.Mutex
		textBuf   strings.Builder
		reasonBuf strings.Builder
		tools     []domain.NodeChatTool
	)

	res, err := runner.SendPrompt(turnCtx, domain.PromptInput{
		TurnID: turn.turnID,
		Text:   turn.text,
	}, func(ev domain.AgentEvent) {
		switch ev.Type {
		case "delta":
			accMu.Lock()
			textBuf.WriteString(ev.Text)
			accMu.Unlock()
			m.emitBotEvent(botID, domain.BotStreamEvent{
				Type:   "delta",
				TurnID: turn.turnID,
				Text:   ev.Text,
				TS:     nowISO(),
			})
		case "reasoning_delta":
			accMu.Lock()
			reasonBuf.WriteString(ev.Text)
			accMu.Unlock()
			m.emitBotEvent(botID, domain.BotStreamEvent{
				Type:   "reasoning_delta",
				TurnID: turn.turnID,
				Text:   ev.Text,
				TS:     nowISO(),
			})
		case "tool_start":
			accMu.Lock()
			tools = append(tools, domain.NodeChatTool{
				ID:     ev.ToolID,
				Name:   ev.ToolName,
				Status: "running",
			})
			accMu.Unlock()
			m.emitBotEvent(botID, domain.BotStreamEvent{
				Type:     "tool_start",
				TurnID:   turn.turnID,
				ToolID:   ev.ToolID,
				ToolName: ev.ToolName,
				TS:       nowISO(),
			})
		case "tool_end":
			okVal := ev.OK
			accMu.Lock()
			for i := range tools {
				if tools[i].ID == ev.ToolID {
					if okVal {
						tools[i].Status = "done"
					} else {
						tools[i].Status = "error"
					}
					break
				}
			}
			accMu.Unlock()
			m.emitBotEvent(botID, domain.BotStreamEvent{
				Type:   "tool_end",
				TurnID: turn.turnID,
				ToolID: ev.ToolID,
				OK:     &okVal,
				TS:     nowISO(),
			})
		case "models_updated":
			health := runner.Health()
			slot.mu.Lock()
			slot.runtime.AvailableModels = health.AvailableModels
			slot.runtime.CurrentModelID = health.CurrentModelID
			slot.runtime.UpdatedAt = nowISO()
			view := slot.viewLocked()
			slot.mu.Unlock()
			m.emitBotUpdated(view)
		}
	})

	accMu.Lock()
	accText := strings.TrimSpace(textBuf.String())
	accReason := strings.TrimSpace(reasonBuf.String())
	toolsCopy := append([]domain.NodeChatTool(nil), tools...)
	accMu.Unlock()

	slot.mu.Lock()
	wasInterrupted := slot.interruptedTurn == turn.turnID
	slot.mu.Unlock()

	if err != nil {
		for i := range toolsCopy {
			if toolsCopy[i].Status == "running" {
				toolsCopy[i].Status = "error"
			}
		}
		if wasInterrupted || errors.Is(err, context.Canceled) {
			msg := domain.NodeChatMessage{
				ID:        store.NewID("msg"),
				BotID:     botID,
				Role:      "bot",
				Text:      accText,
				Reasoning: accReason,
				Tools:     toolsCopy,
				Status:    "interrupted",
				TS:        nowISO(),
			}
			_ = m.store.AppendMessage(botID, msg)
			m.emitBotEvent(botID, domain.BotStreamEvent{
				Type:   "turn_end",
				TurnID: turn.turnID,
				Text:   accText,
				Status: "interrupted",
				TS:     nowISO(),
			})
			return
		}
		m.finishTurnWithError(botID, turn.turnID, accText, accReason, toolsCopy, err)
		return
	}

	for i := range toolsCopy {
		if toolsCopy[i].Status == "running" {
			toolsCopy[i].Status = "done"
		}
	}
	finalText := strings.TrimSpace(res.FinalText)
	if finalText == "" {
		finalText = accText
	}
	botMsg := domain.NodeChatMessage{
		ID:        store.NewID("msg"),
		BotID:     botID,
		Role:      "bot",
		Text:      finalText,
		Reasoning: accReason,
		Tools:     toolsCopy,
		Status:    "done",
		TS:        nowISO(),
	}
	_ = m.store.AppendMessage(botID, botMsg)

	m.emitBotEvent(botID, domain.BotStreamEvent{
		Type:   "turn_end",
		TurnID: turn.turnID,
		Text:   finalText,
		Status: "done",
		TS:     nowISO(),
	})
}

func (m *Manager) finishTurnWithError(botID, turnID, accText, accReason string, tools []domain.NodeChatTool, err error) {
	m.logger.Error("runtime", botID, fmt.Sprintf("turn %s failed: %v", turnID, err))
	botMsg := domain.NodeChatMessage{
		ID:        store.NewID("msg"),
		BotID:     botID,
		Role:      "bot",
		Text:      accText,
		Reasoning: accReason,
		Tools:     tools,
		Status:    "error",
		TS:        nowISO(),
	}
	_ = m.store.AppendMessage(botID, botMsg)
	m.emitBotEvent(botID, domain.BotStreamEvent{
		Type:    "error",
		TurnID:  turnID,
		Message: err.Error(),
		TS:      nowISO(),
	})
	m.emitBotEvent(botID, domain.BotStreamEvent{
		Type:   "turn_end",
		TurnID: turnID,
		Text:   accText,
		Status: "error",
		TS:     nowISO(),
	})
}

// ── Event Bus ───────────────────────────────────────────────────────────────

func (m *Manager) SubscribeNode(fn func(domain.NodeEvent)) func() {
	m.subMu.Lock()
	m.nextSubID++
	id := m.nextSubID
	m.nodeSubs[id] = fn
	m.subMu.Unlock()
	return func() {
		m.subMu.Lock()
		delete(m.nodeSubs, id)
		m.subMu.Unlock()
	}
}

func (m *Manager) SubscribeBot(botID string, fn func(domain.BotStreamEvent)) func() {
	m.subMu.Lock()
	m.nextSubID++
	id := m.nextSubID
	if m.botSubs[botID] == nil {
		m.botSubs[botID] = make(map[uint64]func(domain.BotStreamEvent))
	}
	m.botSubs[botID][id] = fn
	m.subMu.Unlock()

	return func() {
		m.subMu.Lock()
		if subs := m.botSubs[botID]; subs != nil {
			delete(subs, id)
			if len(subs) == 0 {
				delete(m.botSubs, botID)
			}
		}
		m.subMu.Unlock()
	}
}

func (m *Manager) emitBotUpdated(view domain.NodeBotView) {
	v := view
	m.emitNodeEvent(domain.NodeEvent{
		Type:  "bot_updated",
		TS:    nowISO(),
		BotID: v.Bot.ID,
		Bot:   &v,
	})
}

func (m *Manager) emitNodeEvent(ev domain.NodeEvent) {
	m.subMu.RLock()
	subs := make([]func(domain.NodeEvent), 0, len(m.nodeSubs))
	for _, fn := range m.nodeSubs {
		subs = append(subs, fn)
	}
	m.subMu.RUnlock()
	for _, fn := range subs {
		fn(ev)
	}
}

func (m *Manager) emitBotEvent(botID string, ev domain.BotStreamEvent) {
	m.subMu.RLock()
	var subs []func(domain.BotStreamEvent)
	if m.botSubs[botID] != nil {
		subs = make([]func(domain.BotStreamEvent), 0, len(m.botSubs[botID]))
		for _, fn := range m.botSubs[botID] {
			subs = append(subs, fn)
		}
	}
	m.subMu.RUnlock()
	for _, fn := range subs {
		fn(ev)
	}
}

// ── Read-Only Code Inspection & Internal Git Operations ─────────────────────

const gitMetaCacheTTL = 5 * time.Second

func (m *Manager) refreshSlotGitMetaBestEffort(slot *botSlot, force bool) {
	slot.mu.Lock()
	workingDir := slot.record.WorkingDir
	lastChecked := slot.gitMetaAt
	slot.mu.Unlock()

	if !force && !lastChecked.IsZero() && time.Since(lastChecked) < gitMetaCacheTTL {
		return
	}

	var branch string
	var dirtyPtr *int
	if m.gitClient.IsGitRepo(workingDir) {
		ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
		st, err := m.gitClient.Status(ctx, workingDir)
		cancel()
		if err == nil && st.IsGitRepo {
			branch = st.Branch
			dirty := 0
			for _, f := range st.Files {
				if !gitclient.IsSensitivePath(f.Path) {
					dirty++
				}
			}
			dirtyPtr = &dirty
		}
	}

	slot.mu.Lock()
	slot.runtime.GitBranch = branch
	slot.runtime.GitDirtyCount = dirtyPtr
	slot.gitMetaAt = time.Now()
	slot.mu.Unlock()
}

func (m *Manager) currentGitAuth() gitclient.AuthContext {
	m.mu.RLock()
	cfg := m.nodeCfg.HubUplink
	m.mu.RUnlock()
	return gitclient.AuthContext{
		HubURL:    cfg.HubURL,
		NodeToken: cfg.NodeToken,
	}
}

func (m *Manager) InspectChanges(ctx context.Context, botID string, req domain.InspectChangesRequest) (domain.InspectChangesResult, error) {
	slot, err := m.getSlot(botID)
	if err != nil {
		return domain.InspectChangesResult{}, err
	}
	slot.mu.Lock()
	workingDir := slot.record.WorkingDir
	slot.mu.Unlock()

	res, err := m.inspector.InspectChanges(ctx, botID, workingDir, req)
	if err != nil {
		return domain.InspectChangesResult{}, err
	}
	if res.Mode == "git" {
		dirty := res.TotalFiles
		slot.mu.Lock()
		slot.runtime.GitBranch = res.Branch
		slot.runtime.GitDirtyCount = &dirty
		slot.gitMetaAt = time.Now()
		slot.mu.Unlock()
	}
	return res, nil
}

func (m *Manager) ListFiles(ctx context.Context, botID string, relPath string, maxDepth int) (domain.ListFilesResult, error) {
	slot, err := m.getSlot(botID)
	if err != nil {
		return domain.ListFilesResult{}, err
	}
	slot.mu.Lock()
	workingDir := slot.record.WorkingDir
	slot.mu.Unlock()
	return m.inspector.ListFiles(ctx, botID, workingDir, relPath, maxDepth)
}

func (m *Manager) ReadFile(ctx context.Context, botID string, relPath string, startLine int, endLine int) (domain.ReadFileResult, error) {
	slot, err := m.getSlot(botID)
	if err != nil {
		return domain.ReadFileResult{}, err
	}
	slot.mu.Lock()
	workingDir := slot.record.WorkingDir
	slot.mu.Unlock()
	return m.inspector.ReadFile(ctx, botID, workingDir, relPath, startLine, endLine)
}

func (m *Manager) GrepFiles(ctx context.Context, botID string, query string, relPath string, maxResults int) (domain.GrepFilesResult, error) {
	slot, err := m.getSlot(botID)
	if err != nil {
		return domain.GrepFilesResult{}, err
	}
	slot.mu.Lock()
	workingDir := slot.record.WorkingDir
	slot.mu.Unlock()
	return m.inspector.GrepFiles(ctx, botID, workingDir, query, relPath, maxResults)
}

func (m *Manager) GitSync(ctx context.Context, botID string, req domain.GitSyncRequest) (domain.GitSyncResult, error) {
	slot, err := m.getSlot(botID)
	if err != nil {
		return domain.GitSyncResult{}, err
	}
	slot.mu.Lock()
	workingDir := slot.record.WorkingDir
	slot.mu.Unlock()

	res, err := m.gitClient.Sync(ctx, workingDir, req, m.currentGitAuth())
	if err != nil {
		return domain.GitSyncResult{}, err
	}
	res.BotID = botID

	m.refreshSlotGitMetaBestEffort(slot, true)
	slot.mu.Lock()
	view := slot.viewLocked()
	slot.mu.Unlock()
	m.logger.Info("git", botID, fmt.Sprintf("git_sync completed (engine=%s, remote=%s, branch=%s)", res.Engine, res.RemoteName, res.Branch))
	m.emitBotUpdated(view)
	return res, nil
}

func (m *Manager) GitPushBranch(ctx context.Context, botID string, req domain.GitPushBranchRequest) (domain.GitPushBranchResult, error) {
	slot, err := m.getSlot(botID)
	if err != nil {
		return domain.GitPushBranchResult{}, err
	}
	slot.mu.Lock()
	workingDir := slot.record.WorkingDir
	slot.mu.Unlock()

	res, err := m.gitClient.PushBranch(ctx, workingDir, botID, req, m.currentGitAuth())
	if err != nil {
		return domain.GitPushBranchResult{}, err
	}
	res.BotID = botID

	m.refreshSlotGitMetaBestEffort(slot, true)
	slot.mu.Lock()
	view := slot.viewLocked()
	slot.mu.Unlock()
	m.logger.Info("git", botID, fmt.Sprintf("git_push_branch completed (engine=%s, remote=%s, branch=%s, commit=%s, files=%d, skipped=%d)", res.Engine, res.RemoteName, res.Branch, res.CommitHash, res.FilesCommitted, len(res.SkippedFiles)))
	m.emitBotUpdated(view)
	return res, nil
}

// ── Helpers ─────────────────────────────────────────────────────────────────

func (m *Manager) getSlot(botID string) (*botSlot, error) {
	m.mu.RLock()
	slot, ok := m.slots[botID]
	m.mu.RUnlock()
	if !ok {
		return nil, domain.NotFoundError(fmt.Sprintf("bot %s not found", botID))
	}
	return slot, nil
}

func validateWorkingDir(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", domain.ValidationError("workingDir is required", map[string]any{"field": "workingDir"})
	}
	if domain.IsUNCNetworkPath(trimmed) {
		return "", domain.ValidationError("UNC network paths are forbidden", map[string]any{"field": "workingDir"})
	}
	if trimmed == "~" {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", domain.ValidationError("failed to resolve home dir", map[string]any{"field": "workingDir"})
		}
		trimmed = home
	} else if strings.HasPrefix(trimmed, "~/") {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", domain.ValidationError("failed to resolve home dir", map[string]any{"field": "workingDir"})
		}
		trimmed = filepath.Join(home, trimmed[2:])
	}
	if !filepath.IsAbs(trimmed) {
		return "", domain.ValidationError("workingDir must be an absolute path", map[string]any{"field": "workingDir"})
	}
	cleaned := filepath.Clean(trimmed)
	info, err := os.Stat(cleaned)
	if err != nil {
		return "", domain.ValidationError(fmt.Sprintf("workingDir does not exist: %s", cleaned), map[string]any{"field": "workingDir"})
	}
	if !info.IsDir() {
		return "", domain.ValidationError(fmt.Sprintf("workingDir is not a directory: %s", cleaned), map[string]any{"field": "workingDir"})
	}
	return cleaned, nil
}

func validateMCPServers(specs []domain.NodeMcpServerSpec) error {
	for i, s := range specs {
		if strings.TrimSpace(s.Name) == "" {
			return domain.ValidationError("mcpServer name is required", map[string]any{"field": fmt.Sprintf("mcpServers[%d].name", i)})
		}
		if strings.TrimSpace(s.URL) == "" {
			return domain.ValidationError("mcpServer url is required", map[string]any{"field": fmt.Sprintf("mcpServers[%d].url", i)})
		}
	}
	return nil
}

func copyMCPServers(specs []domain.NodeMcpServerSpec) []domain.NodeMcpServerSpec {
	if len(specs) == 0 {
		return nil
	}
	out := make([]domain.NodeMcpServerSpec, len(specs))
	for i, s := range specs {
		headers := make([]domain.NodeMcpHeader, len(s.Headers))
		copy(headers, s.Headers)
		out[i] = domain.NodeMcpServerSpec{
			Name:    strings.TrimSpace(s.Name),
			URL:     strings.TrimSpace(s.URL),
			Headers: headers,
		}
	}
	return out
}

// normalizeLocalLoopbackBaseURL converts a daemon listenAddr (such as ":9910", "0.0.0.0:9910",
// "[::]:9910", "127.0.0.1:9910", or "[::1]:9910") into an http:// base URL reachable on loopback.
func normalizeLocalLoopbackBaseURL(listenAddr string) string {
	trimmed := strings.TrimSpace(listenAddr)
	if trimmed == "" {
		return ""
	}
	trimmed = strings.TrimPrefix(trimmed, "http://")
	trimmed = strings.TrimPrefix(trimmed, "https://")
	trimmed = strings.TrimRight(trimmed, "/")

	host, port, err := net.SplitHostPort(trimmed)
	if err != nil {
		// Handle bare host/port fallback defensively.
		return "http://" + trimmed
	}
	switch strings.TrimSpace(host) {
	case "", "0.0.0.0", "::", "*":
		host = "127.0.0.1"
	}
	return "http://" + net.JoinHostPort(host, port)
}

// resolveRuntimeMCPServers builds an in-memory MCP server list for RunnerStartOptions without
// mutating persisted Bot records or writing any tokens to disk:
//   - Relative URLs (e.g. "/mcp/bots/<centerBotId>"):
//     * When localListenAddr is non-empty (normal daemon mode), always resolves to the local
//       loopback MCP tunnel proxy (http://127.0.0.1:<port>/mcp/bots/<centerBotId>) and injects
//       "Authorization: Bearer <localMcpSecret>" in memory (never hn_*, never requires hubUrl to be
//       online at startup).
//     * Only when localListenAddr == "" (legacy/test fallback) falls back to hubUplink.hubUrl +
//       hn_* injection (skipping with a warn log if hubUrl is unset).
//   - Absolute URLs (external/third-party MCP servers): preserved as-is without ever injecting
//     localMcpSecret or hn_*.
func resolveRuntimeMCPServers(
	specs []domain.NodeMcpServerSpec,
	localListenAddr string,
	localMcpSecret string,
	auth gitclient.AuthContext,
	logger *Logger,
	botID string,
) []domain.NodeMcpServerSpec {
	if len(specs) == 0 {
		return nil
	}
	localBase := normalizeLocalLoopbackBaseURL(localListenAddr)
	localSecret := strings.TrimSpace(localMcpSecret)
	hubToken := strings.TrimSpace(auth.NodeToken)

	out := make([]domain.NodeMcpServerSpec, 0, len(specs))
	for _, s := range specs {
		name := strings.TrimSpace(s.Name)
		rawURL := strings.TrimSpace(s.URL)
		if rawURL == "" {
			continue
		}

		headers := make([]domain.NodeMcpHeader, 0, len(s.Headers)+1)
		hasAuthHeader := false
		for _, h := range s.Headers {
			headers = append(headers, h)
			if strings.EqualFold(strings.TrimSpace(h.Name), "Authorization") {
				hasAuthHeader = true
			}
		}

		if strings.HasPrefix(rawURL, "/") && !strings.HasPrefix(rawURL, "//") {
			if localBase != "" {
				resolvedURL := localBase + rawURL
				if localSecret != "" && !hasAuthHeader {
					headers = append(headers, domain.NodeMcpHeader{
						Name:  "Authorization",
						Value: "Bearer " + localSecret,
					})
				}
				out = append(out, domain.NodeMcpServerSpec{
					Name:    name,
					URL:     resolvedURL,
					Headers: headers,
				})
				continue
			}

			// Fallback only when localListenAddr == "" (unit test / headless mode without local HTTP server).
			cleanURL, sameOrigin, err := gitclient.ResolveRepoURL(rawURL, auth.HubURL)
			if err != nil {
				if logger != nil {
					logger.Warn("runtime", botID, fmt.Sprintf("skipping relative MCP server %q (%s): hubUplink.hubUrl is not configured", name, rawURL))
				}
				continue
			}
			if sameOrigin && hubToken != "" && !hasAuthHeader {
				headers = append(headers, domain.NodeMcpHeader{
					Name:  "Authorization",
					Value: "Bearer " + hubToken,
				})
			}
			out = append(out, domain.NodeMcpServerSpec{
				Name:    name,
				URL:     cleanURL,
				Headers: headers,
			})
			continue
		}

		// Absolute URL external MCP server: keep verbatim and never inject any local or hub token.
		out = append(out, domain.NodeMcpServerSpec{
			Name:    name,
			URL:     rawURL,
			Headers: headers,
		})
	}
	return out
}

func nowISO() string {
	return time.Now().UTC().Format(time.RFC3339Nano)
}
