package uplink

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
)

const (
	defaultHeartbeatInterval = 25 * time.Second
	defaultPongTimeout       = 10 * time.Second
	defaultInitialBackoff    = 1 * time.Second
	defaultMaxBackoff        = 30 * time.Second
	dialTimeout              = 10 * time.Second
	dropWarnThrottle         = 5 * time.Second
	maxUplinkReadBytes       = MaxMCPPayloadBytes + 64*1024
)

// HelloPayload is sent immediately upon establishing an outbound federation WSS connection.
type HelloPayload struct {
	Type               string                     `json:"type"`
	NodeID             string                     `json:"nodeId"`
	Name               string                     `json:"name"`
	Hostname           string                     `json:"hostname"`
	OS                 string                     `json:"os"`
	Arch               string                     `json:"arch"`
	Version            string                     `json:"version"`
	Bots               []domain.NodeBotView       `json:"bots"`
	DetectedFrameworks []domain.DetectedFramework `json:"detectedFrameworks"`
	GitEngine          *domain.GitEngineInfo      `json:"gitEngine,omitempty"`
	TS                 string                     `json:"ts"`
}

// Options configures the federation uplink WSS client.
type Options struct {
	InitialConfig     domain.HubUplinkConfig
	HelloProvider     func() HelloPayload
	Handler           CommandHandler
	OnStatusChange    func(domain.HubUplinkView)
	Log               func(level domain.LogLevel, msg string)
	HeartbeatInterval time.Duration
	PongTimeout       time.Duration
	InitialBackoff    time.Duration
	MaxBackoff        time.Duration
}

// Client manages the optional outbound WSS federation connection to a central Hub.
// When disabled or hubUrl is empty, it remains silently idle without errors.
type Client struct {
	opts Options

	mu              sync.RWMutex
	cfg             domain.HubUplinkConfig
	status          domain.UplinkStatus
	lastError       string
	lastConnectedAt string
	lastPongAt      string
	connCancel      context.CancelFunc
	activeSession   *uplinkSession

	droppedFrames   atomic.Int64
	lastDropLogNano atomic.Int64

	wakeCh chan struct{}
	stopCh chan struct{}
	doneCh chan struct{}

	started   bool
	startOnce sync.Once
	stopOnce  sync.Once
}

func NewClient(opts Options) *Client {
	if opts.HeartbeatInterval <= 0 {
		opts.HeartbeatInterval = defaultHeartbeatInterval
	}
	if opts.PongTimeout <= 0 {
		opts.PongTimeout = defaultPongTimeout
	}
	if opts.InitialBackoff <= 0 {
		opts.InitialBackoff = defaultInitialBackoff
	}
	if opts.MaxBackoff <= 0 {
		opts.MaxBackoff = defaultMaxBackoff
	}
	return &Client{
		opts:   opts,
		cfg:    opts.InitialConfig,
		status: domain.UplinkStatusDisabled,
		wakeCh: make(chan struct{}, 1),
		stopCh: make(chan struct{}),
		doneCh: make(chan struct{}),
	}
}

func (c *Client) log(level domain.LogLevel, msg string) {
	if c.opts.Log != nil {
		c.opts.Log(level, msg)
	}
}

// Start launches the background uplink supervisor loop.
func (c *Client) Start(ctx context.Context) {
	c.startOnce.Do(func() {
		c.mu.Lock()
		c.started = true
		c.mu.Unlock()
		go c.run(ctx)
	})
}

// Stop terminates any active uplink connection and waits for the supervisor loop to exit.
func (c *Client) Stop() {
	c.stopOnce.Do(func() {
		close(c.stopCh)
		c.cancelActiveConn()
		c.signalWake()
	})
	c.mu.RLock()
	wasStarted := c.started
	c.mu.RUnlock()
	if wasStarted {
		<-c.doneCh
	}
}

// UpdateConfig hot-reloads hub uplink settings and triggers reconnect or clean disconnect.
func (c *Client) UpdateConfig(cfg domain.HubUplinkConfig) {
	c.mu.Lock()
	c.cfg = cfg
	c.mu.Unlock()
	c.cancelActiveConn()
	c.signalWake()
}

// Reconnect forces an immediate reconnection attempt when enabled.
func (c *Client) Reconnect() domain.UplinkStatus {
	c.mu.RLock()
	enabled := c.cfg.Enabled && strings.TrimSpace(c.cfg.HubURL) != ""
	c.mu.RUnlock()
	if !enabled {
		c.setStatus(domain.UplinkStatusDisabled, "", "")
		return domain.UplinkStatusDisabled
	}
	c.setStatus(domain.UplinkStatusReconnecting, "", "")
	c.cancelActiveConn()
	c.signalWake()
	return c.View().Status
}

// View returns the sanitized public uplink view (never exposes raw NodeToken).
func (c *Client) View() domain.HubUplinkView {
	c.mu.RLock()
	defer c.mu.RUnlock()
	hasToken := strings.TrimSpace(c.cfg.NodeToken) != ""
	return domain.HubUplinkView{
		Enabled:          c.cfg.Enabled,
		HubURL:           c.cfg.HubURL,
		HasNodeToken:     hasToken,
		NodeTokenPreview: domain.MaskToken(c.cfg.NodeToken),
		Status:           c.status,
		LastError:        c.lastError,
		LastConnectedAt:  c.lastConnectedAt,
		LastPongAt:       c.lastPongAt,
		DroppedFrames:    c.droppedFrames.Load(),
	}
}

func (c *Client) recordDroppedFrame() {
	total := c.droppedFrames.Add(1)
	nowNano := time.Now().UnixNano()
	prev := c.lastDropLogNano.Load()
	if prev == 0 || nowNano-prev >= int64(dropWarnThrottle) {
		if c.lastDropLogNano.CompareAndSwap(prev, nowNano) {
			c.log(domain.LogWarn, fmt.Sprintf("uplink send buffer full; dropped outbound frame (totalDropped=%d)", total))
		}
	}
}

func (c *Client) recordPong() {
	c.mu.Lock()
	c.lastPongAt = time.Now().UTC().Format(time.RFC3339Nano)
	c.mu.Unlock()
}

// SendMCPRequest tunnels an MCP JSON-RPC HTTP request from a local edge ACP subprocess
// through the active /ws/node connection to the Center Hub and awaits the paired mcp_response.
func (c *Client) SendMCPRequest(ctx context.Context, botID string, method string, body json.RawMessage) (int, json.RawMessage, error) {
	c.mu.RLock()
	sess := c.activeSession
	c.mu.RUnlock()
	if sess == nil {
		return 0, nil, ErrUplinkOffline
	}
	return sess.sendMCPRequest(ctx, botID, method, body)
}

func (c *Client) signalWake() {
	select {
	case c.wakeCh <- struct{}{}:
	default:
	}
}

func (c *Client) cancelActiveConn() {
	c.mu.Lock()
	cancel := c.connCancel
	c.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (c *Client) setStatus(status domain.UplinkStatus, lastErr string, connectedAt string) {
	c.mu.Lock()
	changed := c.status != status || c.lastError != lastErr || (connectedAt != "" && c.lastConnectedAt != connectedAt)
	c.status = status
	c.lastError = lastErr
	if connectedAt != "" {
		c.lastConnectedAt = connectedAt
	}
	view := domain.HubUplinkView{
		Enabled:          c.cfg.Enabled,
		HubURL:           c.cfg.HubURL,
		HasNodeToken:     strings.TrimSpace(c.cfg.NodeToken) != "",
		NodeTokenPreview: domain.MaskToken(c.cfg.NodeToken),
		Status:           c.status,
		LastError:        c.lastError,
		LastConnectedAt:  c.lastConnectedAt,
		LastPongAt:       c.lastPongAt,
		DroppedFrames:    c.droppedFrames.Load(),
	}
	c.mu.Unlock()

	if changed && c.opts.OnStatusChange != nil {
		c.opts.OnStatusChange(view)
	}
}

func (c *Client) run(parentCtx context.Context) {
	defer close(c.doneCh)

	backoff := c.opts.InitialBackoff

	for {
		select {
		case <-parentCtx.Done():
			return
		case <-c.stopCh:
			return
		default:
		}

		c.mu.RLock()
		cfg := c.cfg
		c.mu.RUnlock()

		if !cfg.Enabled || strings.TrimSpace(cfg.HubURL) == "" {
			backoff = c.opts.InitialBackoff
			c.setStatus(domain.UplinkStatusDisabled, "", "")
			if !c.waitForWakeOrStop(parentCtx, 0) {
				return
			}
			continue
		}

		targetURL, err := NormalizeUplinkURL(cfg.HubURL)
		if err != nil {
			c.setStatus(domain.UplinkStatusError, err.Error(), "")
			c.log(domain.LogWarn, fmt.Sprintf("invalid hub uplink url: %v", err))
			if !c.waitForWakeOrStop(parentCtx, 0) {
				return
			}
			continue
		}

		if backoff == c.opts.InitialBackoff {
			c.setStatus(domain.UplinkStatusConnecting, "", "")
		} else {
			c.setStatus(domain.UplinkStatusReconnecting, c.View().LastError, "")
		}

		connCtx, cancelConn := context.WithCancel(parentCtx)
		c.mu.Lock()
		c.connCancel = cancelConn
		c.mu.Unlock()

		connected, sessionErr := c.connectAndServe(connCtx, targetURL, cfg.NodeToken)

		cancelConn()
		c.mu.Lock()
		c.connCancel = nil
		c.mu.Unlock()

		select {
		case <-parentCtx.Done():
			return
		case <-c.stopCh:
			return
		default:
		}

		// Re-check if config was updated or disabled while connected.
		c.mu.RLock()
		stillEnabled := c.cfg.Enabled && strings.TrimSpace(c.cfg.HubURL) != ""
		c.mu.RUnlock()
		if !stillEnabled {
			backoff = c.opts.InitialBackoff
			c.setStatus(domain.UplinkStatusDisabled, "", "")
			continue
		}

		if connected {
			backoff = c.opts.InitialBackoff
		}

		errMsg := ""
		if sessionErr != nil {
			errMsg = sessionErr.Error()
			c.log(domain.LogWarn, fmt.Sprintf("hub uplink disconnected (%s), retrying in %s", errMsg, backoff))
		}
		c.setStatus(domain.UplinkStatusReconnecting, errMsg, "")

		if !c.waitForWakeOrStop(parentCtx, backoff) {
			return
		}
		backoff *= 2
		if backoff > c.opts.MaxBackoff {
			backoff = c.opts.MaxBackoff
		}
	}
}

func (c *Client) waitForWakeOrStop(ctx context.Context, delay time.Duration) bool {
	if delay <= 0 {
		select {
		case <-ctx.Done():
			return false
		case <-c.stopCh:
			return false
		case <-c.wakeCh:
			return true
		}
	}
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-c.stopCh:
		return false
	case <-c.wakeCh:
		return true
	case <-timer.C:
		return true
	}
}

func (c *Client) connectAndServe(ctx context.Context, targetURL string, token string) (bool, error) {
	dialCtx, cancelDial := context.WithTimeout(ctx, dialTimeout)
	defer cancelDial()

	opts := &websocket.DialOptions{}
	if trimmed := strings.TrimSpace(token); trimmed != "" {
		opts.HTTPHeader = http.Header{
			"Authorization": []string{"Bearer " + trimmed},
		}
	}

	conn, _, err := websocket.Dial(dialCtx, targetURL, opts)
	if err != nil {
		return false, err
	}
	conn.SetReadLimit(maxUplinkReadBytes)

	sessionCtx, cancelSession := context.WithCancel(ctx)
	session := newUplinkSession(conn, c.opts.Handler, c.log, c.recordDroppedFrame, c.recordPong)
	readDone := make(chan struct{})
	readerStarted := false
	writerStarted := false
	var pingWG sync.WaitGroup
	defer func() {
		c.mu.Lock()
		if c.activeSession == session {
			c.activeSession = nil
		}
		c.mu.Unlock()
		cancelSession()
		_ = conn.Close(websocket.StatusNormalClosure, "hub-node uplink closing")
		if readerStarted {
			<-readDone
		}
		pingWG.Wait()
		session.cleanup()
		session.rpcWG.Wait()
		if writerStarted {
			<-session.writeDone
		}
	}()

	var hello HelloPayload
	if c.opts.HelloProvider != nil {
		hello = c.opts.HelloProvider()
	}
	hello.Type = "node_hello"
	hello.TS = time.Now().UTC().Format(time.RFC3339Nano)
	if hello.Bots == nil {
		hello.Bots = []domain.NodeBotView{}
	}
	if hello.DetectedFrameworks == nil {
		hello.DetectedFrameworks = []domain.DetectedFramework{}
	}

	rawHello, err := json.Marshal(hello)
	if err != nil {
		return false, fmt.Errorf("marshal node_hello: %w", err)
	}
	writeCtx, cancelWrite := context.WithTimeout(sessionCtx, 5*time.Second)
	err = conn.Write(writeCtx, websocket.MessageText, rawHello)
	cancelWrite()
	if err != nil {
		return false, fmt.Errorf("send node_hello: %w", err)
	}

	// Start the single serialized writer goroutine after handshake write succeeds.
	writerStarted = true
	session.startWriter(sessionCtx)

	c.mu.Lock()
	c.activeSession = session
	c.mu.Unlock()

	c.setStatus(domain.UplinkStatusConnected, "", time.Now().UTC().Format(time.RFC3339Nano))
	c.log(domain.LogInfo, fmt.Sprintf("hub uplink connected to %s", sanitizeURLForLog(targetURL)))

	// Subscribe to local node/bot changes after reporting connected so node_hello isn't immediately duplicated.
	session.attachNodeSubscription()

	readErrCh := make(chan error, 1)
	readerStarted = true
	go func() {
		defer close(readDone)
		for {
			msgType, data, rErr := conn.Read(sessionCtx)
			if rErr != nil {
				readErrCh <- rErr
				return
			}
			if msgType == websocket.MessageText || msgType == websocket.MessageBinary {
				session.handleFrame(sessionCtx, data)
			}
		}
	}()

	ticker := time.NewTicker(c.opts.HeartbeatInterval)
	defer ticker.Stop()

	pingErrCh := make(chan error, 1)
	var pingInFlight atomic.Bool

	for {
		select {
		case <-ctx.Done():
			return true, nil
		case <-c.stopCh:
			return true, nil
		case rErr := <-readErrCh:
			return true, rErr
		case wErr := <-session.writeErrCh:
			return true, fmt.Errorf("uplink write: %w", wErr)
		case pErr := <-pingErrCh:
			return true, fmt.Errorf("heartbeat pong timeout: %w", pErr)
		case <-ticker.C:
			// Keep application-level JSON ping so Center Hub refreshes session.lastSeenAt.
			session.enqueue(map[string]any{
				"type": "ping",
				"ts":   time.Now().UTC().Format(time.RFC3339Nano),
			})
			if pingInFlight.CompareAndSwap(false, true) {
				pingWG.Add(1)
				go func() {
					defer pingWG.Done()
					defer pingInFlight.Store(false)
					pingCtx, cancelPing := context.WithTimeout(sessionCtx, c.opts.PongTimeout)
					err := conn.Ping(pingCtx)
					cancelPing()
					if err != nil {
						select {
						case pingErrCh <- err:
						default:
						}
						return
					}
					c.recordPong()
				}()
			}
		}
	}
}

// NormalizeUplinkURL validates and converts http(s):// URLs to ws(s):// for outbound WSS dialing.
func NormalizeUplinkURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("hubUrl is empty")
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("invalid hubUrl: %w", err)
	}
	switch strings.ToLower(u.Scheme) {
	case "ws", "wss":
	case "http":
		u.Scheme = "ws"
	case "https":
		u.Scheme = "wss"
	default:
		return "", fmt.Errorf("unsupported hubUrl scheme %q (expected ws/wss/http/https)", u.Scheme)
	}
	if u.Host == "" {
		return "", fmt.Errorf("hubUrl missing host")
	}
	return u.String(), nil
}

func sanitizeURLForLog(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return "<invalid-url>"
	}
	u.User = nil
	u.RawQuery = ""
	u.Fragment = ""
	return u.String()
}
