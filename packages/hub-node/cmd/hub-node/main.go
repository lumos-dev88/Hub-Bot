package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/buildinfo"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/runtime"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/server"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/store"
)

func main() {
	var (
		listenAddr  = flag.String("listen", envOrDefault("HUB_NODE_LISTEN", "127.0.0.1:9910"), "HTTP/WS listen address")
		dataDir     = flag.String("data-dir", envOrDefault("HUB_NODE_DIR", ""), "Node state directory (default ~/.hub-node)")
		webDist     = flag.String("web-dist", envOrDefault("HUB_NODE_WEB_DIST", ""), "Optional static SPA dist directory")
		apiToken    = flag.String("api-token", envOrDefault("HUB_NODE_API_TOKEN", ""), "Optional Bearer token for /api/* and /ws")
		hubURL      = flag.String("hub-url", envOrDefault("HUB_NODE_HUB_URL", ""), "Optional Center Hub /ws/node URL (enables outbound uplink on startup)")
		nodeToken   = flag.String("node-token", envOrDefault("HUB_NODE_TOKEN", ""), "Optional Center Hub pairing token (hn_...)")
		logLevel    = flag.String("log-level", envOrDefault("HUB_NODE_LOG_LEVEL", "info"), "Log level: debug|info|warn|error")
		autoStart   = flag.Bool("auto-start", true, "Auto-start enabled bots on daemon startup")
		showVersion = flag.Bool("version", false, "Print version and exit")
	)
	flag.Parse()

	if *showVersion {
		fmt.Printf("hub-node %s\n", buildinfo.Version)
		return
	}

	st, err := store.Open(*dataDir)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[FATAL] open store: %v\n", err)
		os.Exit(1)
	}

	if trimmedHubURL, trimmedToken := strings.TrimSpace(*hubURL), strings.TrimSpace(*nodeToken); trimmedHubURL != "" || trimmedToken != "" {
		cfg, cfgErr := st.LoadOrInitNodeConfig()
		if cfgErr != nil {
			fmt.Fprintf(os.Stderr, "[FATAL] load node config: %v\n", cfgErr)
			os.Exit(1)
		}
		if trimmedHubURL != "" {
			cfg.HubUplink.HubURL = trimmedHubURL
			cfg.HubUplink.Enabled = true
		}
		if trimmedToken != "" {
			cfg.HubUplink.NodeToken = trimmedToken
		}
		if saveErr := st.SaveNodeConfig(cfg); saveErr != nil {
			fmt.Fprintf(os.Stderr, "[FATAL] save uplink bootstrap config: %v\n", saveErr)
			os.Exit(1)
		}
	}

	logger := runtime.NewLogger(runtime.LoggerOptions{
		FilePath: st.LogFilePath(),
		MinLevel: parseLogLevel(*logLevel),
		Stderr:   runtime.DefaultStderr(),
	})

	ln, err := net.Listen("tcp", *listenAddr)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[FATAL] listen %s: %v\n", *listenAddr, err)
		os.Exit(1)
	}
	actualListenAddr := ln.Addr().String()

	mgr, err := runtime.NewManager(runtime.ManagerOptions{
		Store:         st,
		Logger:        logger,
		ListenAddr:    actualListenAddr,
		AutoStartBots: *autoStart,
	})
	if err != nil {
		_ = ln.Close()
		fmt.Fprintf(os.Stderr, "[FATAL] initialize runtime manager: %v\n", err)
		os.Exit(1)
	}

	srv := server.New(server.Options{
		Manager:  mgr,
		APIToken: *apiToken,
		WebDist:  *webDist,
	})

	httpSrv := &http.Server{
		Addr:              actualListenAddr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	sigCtx, stopSignals := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stopSignals()

	errCh := make(chan error, 1)
	go func() {
		logger.Info("main", "", fmt.Sprintf("hub-node %s listening on http://%s (dataDir=%s)", buildinfo.Version, actualListenAddr, st.DataDir()))
		if err := httpSrv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
		close(errCh)
	}()

	select {
	case <-sigCtx.Done():
		logger.Info("main", "", "received shutdown signal, stopping hub-node gracefully")
	case err := <-errCh:
		if err != nil {
			logger.Error("main", "", fmt.Sprintf("http server error: %v", err))
			os.Exit(1)
		}
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = httpSrv.Shutdown(shutdownCtx)
	mgr.Shutdown(shutdownCtx)
	logger.Info("main", "", "hub-node stopped cleanly")
}

func envOrDefault(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func parseLogLevel(raw string) domain.LogLevel {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "debug":
		return domain.LogDebug
	case "warn", "warning":
		return domain.LogWarn
	case "error":
		return domain.LogError
	default:
		return domain.LogInfo
	}
}
