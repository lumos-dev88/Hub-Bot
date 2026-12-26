package uplink

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
)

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
		mu           sync.Mutex
		hellos       []HelloPayload
		authHeaders  []string
		connectCount int
		activeConns  []*websocket.Conn
	)
	helloCh := make(chan HelloPayload, 4)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		mu.Lock()
		connectCount++
		authHeaders = append(authHeaders, r.Header.Get("Authorization"))
		activeConns = append(activeConns, conn)
		mu.Unlock()

		_, data, err := conn.Read(r.Context())
		if err != nil {
			return
		}
		var hello HelloPayload
		if err := json.Unmarshal(data, &hello); err == nil {
			mu.Lock()
			hellos = append(hellos, hello)
			mu.Unlock()
			helloCh <- hello
		}

		// Keep open until client or test closes it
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
		if h.Type != "node_hello" || h.NodeID != "node-test-1" {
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
	// Force server-side drop to test automatic backoff reconnect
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
