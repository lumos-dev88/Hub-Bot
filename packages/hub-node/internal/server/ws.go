package server

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
)

const (
	wsOutboundBuffer = 256
	wsWriteTimeout   = 10 * time.Second
)

type wsClientFrame struct {
	Type  string `json:"type"`
	BotID string `json:"botId,omitempty"`
	Text  string `json:"text,omitempty"`
}

type wsClient struct {
	conn   *websocket.Conn
	sendCh chan []byte
	doneCh chan struct{}

	mu           sync.Mutex
	unsubNode    func()
	subBotID     string
	unsubBot     func()
	closed       bool
}

func (c *wsClient) enqueue(frame any) {
	data, err := json.Marshal(frame)
	if err != nil {
		return
	}
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	select {
	case c.sendCh <- data:
	default:
		// Drop oldest/skip if slow consumer to protect global runtime event bus.
	}
	c.mu.Unlock()
}

func (c *wsClient) writeLoop(ctx context.Context) {
	defer close(c.doneCh)
	for {
		select {
		case <-ctx.Done():
			return
		case msg, ok := <-c.sendCh:
			if !ok {
				return
			}
			wCtx, cancel := context.WithTimeout(ctx, wsWriteTimeout)
			err := c.conn.Write(wCtx, websocket.MessageText, msg)
			cancel()
			if err != nil {
				return
			}
		}
	}
}

func (c *wsClient) cleanup() {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.closed = true
	unsubNode := c.unsubNode
	unsubBot := c.unsubBot
	c.unsubNode = nil
	c.unsubBot = nil
	c.subBotID = ""
	close(c.sendCh)
	c.mu.Unlock()

	if unsubNode != nil {
		unsubNode()
	}
	if unsubBot != nil {
		unsubBot()
	}
}

func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		OriginPatterns: []string{
			"localhost",
			"localhost:*",
			"127.0.0.1",
			"127.0.0.1:*",
			"[::1]",
			"[::1]:*",
		},
	})
	if err != nil {
		return
	}
	conn.SetReadLimit(1 * 1024 * 1024)

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	client := &wsClient{
		conn:   conn,
		sendCh: make(chan []byte, wsOutboundBuffer),
		doneCh: make(chan struct{}),
	}
	go client.writeLoop(ctx)
	defer func() {
		cancel()
		client.cleanup()
		<-client.doneCh
		_ = conn.Close(websocket.StatusNormalClosure, "")
	}()

	// Handshake frame immediately upon connect.
	info := s.manager.HealthInfo()
	client.enqueue(map[string]any{
		"type":   "ws_connected",
		"nodeId": info.NodeID,
		"ts":     time.Now().UTC().Format(time.RFC3339Nano),
	})

	for {
		_, data, err := conn.Read(ctx)
		if err != nil {
			return
		}
		var frame wsClientFrame
		if err := json.Unmarshal(data, &frame); err != nil {
			continue
		}
		s.handleWSFrame(ctx, client, frame)
	}
}

func (s *Server) handleWSFrame(ctx context.Context, client *wsClient, frame wsClientFrame) {
	switch frame.Type {
	case "ping":
		client.enqueue(map[string]any{"type": "pong"})

	case "sub_node":
		client.mu.Lock()
		already := client.unsubNode != nil
		client.mu.Unlock()
		if !already {
			unsub := s.manager.SubscribeNode(func(ev domain.NodeEvent) {
				client.enqueue(map[string]any{
					"type":  "node_event",
					"event": ev,
				})
			})
			client.mu.Lock()
			if client.closed {
				client.mu.Unlock()
				unsub()
				return
			}
			if client.unsubNode != nil {
				// Race with another sub_node
				client.mu.Unlock()
				unsub()
				return
			}
			client.unsubNode = unsub
			client.mu.Unlock()
		}

	case "unsub_node":
		client.mu.Lock()
		unsub := client.unsubNode
		client.unsubNode = nil
		client.mu.Unlock()
		if unsub != nil {
			unsub()
		}

	case "sub_bot":
		botID := strings.TrimSpace(frame.BotID)
		if botID == "" {
			return
		}
		view, err := s.manager.GetBot(botID)
		if err != nil {
			client.enqueue(map[string]any{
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

		// Replace previous bot subscription on this same WS connection without disconnecting.
		unsubNew := s.manager.SubscribeBot(botID, func(ev domain.BotStreamEvent) {
			client.enqueue(map[string]any{
				"type":  "bot_event",
				"botId": botID,
				"event": ev,
			})
		})

		client.mu.Lock()
		if client.closed {
			client.mu.Unlock()
			unsubNew()
			return
		}
		oldUnsub := client.unsubBot
		client.unsubBot = unsubNew
		client.subBotID = botID
		client.mu.Unlock()

		if oldUnsub != nil {
			oldUnsub()
		}

		active := view.Runtime.ActiveTurns
		client.enqueue(map[string]any{
			"type":  "bot_event",
			"botId": botID,
			"event": domain.BotStreamEvent{
				Type:        "connected",
				Status:      string(view.Runtime.Status),
				ActiveTurns: &active,
				TS:          time.Now().UTC().Format(time.RFC3339Nano),
			},
		})

	case "unsub_bot":
		target := strings.TrimSpace(frame.BotID)
		client.mu.Lock()
		var oldUnsub func()
		if client.unsubBot != nil && (target == "" || target == client.subBotID) {
			oldUnsub = client.unsubBot
			client.unsubBot = nil
			client.subBotID = ""
		}
		client.mu.Unlock()
		if oldUnsub != nil {
			oldUnsub()
		}

	case "send":
		botID := strings.TrimSpace(frame.BotID)
		if _, err := s.manager.EnqueuePrompt(botID, frame.Text); err != nil {
			client.enqueue(map[string]any{
				"type":  "bot_event",
				"botId": botID,
				"event": domain.BotStreamEvent{
					Type:    "error",
					Message: err.Error(),
					TS:      time.Now().UTC().Format(time.RFC3339Nano),
				},
			})
		}

	case "interrupt":
		botID := strings.TrimSpace(frame.BotID)
		if _, err := s.manager.InterruptBot(ctx, botID); err != nil {
			client.enqueue(map[string]any{
				"type":  "bot_event",
				"botId": botID,
				"event": domain.BotStreamEvent{
					Type:    "error",
					Message: err.Error(),
					TS:      time.Now().UTC().Format(time.RFC3339Nano),
				},
			})
		}
	}
}
