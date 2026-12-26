package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	goruntime "runtime"
	"strings"
	"syscall"
	"time"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/acp"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/buildinfo"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/doctor"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/gitclient"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/runtime"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/server"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/service"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/store"
)

func main() {
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "doctor":
			os.Exit(runDoctorSubcommand(os.Args[2:]))
		case "install":
			os.Exit(runInstallSubcommand(os.Args[2:]))
		case "uninstall":
			os.Exit(runUninstallSubcommand(os.Args[2:]))
		}
	}

	runDaemon(os.Args[1:])
}

func runDaemon(args []string) {
	fs := flag.NewFlagSet("hub-node", flag.ExitOnError)
	var (
		listenAddr  = fs.String("listen", envOrDefault("HUB_NODE_LISTEN", "127.0.0.1:9910"), "HTTP/WS listen address")
		dataDir     = fs.String("data-dir", envOrDefault("HUB_NODE_DIR", ""), "Node state directory (default ~/.hub-node)")
		webDist     = fs.String("web-dist", envOrDefault("HUB_NODE_WEB_DIST", ""), "Optional static SPA dist directory")
		apiToken    = fs.String("api-token", envOrDefault("HUB_NODE_API_TOKEN", ""), "Optional Bearer token for /api/* and /ws")
		hubURL      = fs.String("hub-url", envOrDefault("HUB_NODE_HUB_URL", ""), "Optional Center Hub /ws/node URL (enables outbound uplink on startup)")
		nodeToken   = fs.String("node-token", envOrDefault("HUB_NODE_TOKEN", ""), "Optional Center Hub pairing token (hn_...)")
		logLevel    = fs.String("log-level", envOrDefault("HUB_NODE_LOG_LEVEL", "info"), "Log level: debug|info|warn|error")
		autoStart   = fs.Bool("auto-start", true, "Auto-start enabled bots on daemon startup")
		showVersion = fs.Bool("version", false, "Print version and exit")
	)
	_ = fs.Parse(args)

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

func runDoctorSubcommand(args []string) int {
	fs := flag.NewFlagSet("hub-node doctor", flag.ContinueOnError)
	var (
		jsonOut = fs.Bool("json", false, "Output structured JSON report")
		dataDir = fs.String("data-dir", envOrDefault("HUB_NODE_DIR", ""), "Node state directory (default ~/.hub-node)")
	)
	if err := fs.Parse(args); err != nil {
		return 2
	}

	st, err := store.OpenReadOnly(*dataDir)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[ERROR] resolve data-dir: %v\n", err)
		return 1
	}

	cfg, cfgErr := st.LoadNodeConfig()
	if cfgErr != nil {
		host, _ := os.Hostname()
		if host == "" {
			host = "hub-node"
		}
		cfg = domain.NodeConfig{Name: host}
	}

	botRecs, err := st.ListBots()
	if err != nil {
		fmt.Fprintf(os.Stderr, "[ERROR] read bots: %v\n", err)
		return 1
	}
	botViews := make([]domain.NodeBotView, 0, len(botRecs))
	for _, rec := range botRecs {
		botViews = append(botViews, domain.NodeBotView{Bot: rec})
	}

	uplinkView := domain.HubUplinkView{
		Enabled:      cfg.HubUplink.Enabled,
		HubURL:       cfg.HubUplink.HubURL,
		HasNodeToken: strings.TrimSpace(cfg.HubUplink.NodeToken) != "",
		Status:       domain.UplinkStatusDisabled,
	}

	report := doctor.Run(doctor.Input{
		NodeID:             cfg.NodeID,
		Name:               cfg.Name,
		Version:            buildinfo.Version,
		OS:                 goruntime.GOOS,
		Arch:               goruntime.GOARCH,
		OfflineCLI:         true,
		Uplink:             uplinkView,
		GitEngine:          gitclient.DetectEngine(),
		DetectedFrameworks: acp.DetectFrameworks(),
		Bots:               botViews,
		KnownSecrets: []string{
			cfg.HubUplink.NodeToken,
			os.Getenv("HUB_NODE_TOKEN"),
			os.Getenv("HUB_NODE_API_TOKEN"),
		},
	})

	if *jsonOut {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		if err := enc.Encode(report); err != nil {
			fmt.Fprintf(os.Stderr, "[ERROR] encode json: %v\n", err)
			return 1
		}
	} else {
		fmt.Print(doctor.FormatHumanReport(report))
	}

	if report.Summary.Error > 0 {
		return 1
	}
	return 0
}

func runInstallSubcommand(args []string) int {
	fs := flag.NewFlagSet("hub-node install", flag.ContinueOnError)
	var (
		dryRun     = fs.Bool("dry-run", false, "Print target path and generated config without modifying the host")
		jsonOut    = fs.Bool("json", false, "Output structured JSON result")
		listenAddr = fs.String("listen", envOrDefault("HUB_NODE_LISTEN", "127.0.0.1:9910"), "HTTP/WS listen address")
		dataDir    = fs.String("data-dir", envOrDefault("HUB_NODE_DIR", ""), "Node state directory (default ~/.hub-node)")
		webDist    = fs.String("web-dist", envOrDefault("HUB_NODE_WEB_DIST", ""), "Optional static SPA dist directory")
	)
	if err := fs.Parse(args); err != nil {
		return 2
	}

	res, err := service.Install(service.Config{
		ListenAddr: *listenAddr,
		DataDir:    *dataDir,
		WebDist:    *webDist,
		DryRun:     *dryRun,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "[ERROR] install: %v\n", err)
		return 1
	}

	if *jsonOut {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(res)
	} else {
		fmt.Print(service.FormatHumanResult(res))
	}
	return 0
}

func runUninstallSubcommand(args []string) int {
	fs := flag.NewFlagSet("hub-node uninstall", flag.ContinueOnError)
	var (
		dryRun  = fs.Bool("dry-run", false, "Print target path without modifying the host")
		jsonOut = fs.Bool("json", false, "Output structured JSON result")
		dataDir = fs.String("data-dir", envOrDefault("HUB_NODE_DIR", ""), "Node state directory (default ~/.hub-node)")
	)
	if err := fs.Parse(args); err != nil {
		return 2
	}

	res, err := service.Uninstall(service.Config{
		DataDir: *dataDir,
		DryRun:  *dryRun,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "[ERROR] uninstall: %v\n", err)
		return 1
	}

	if *jsonOut {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(res)
	} else {
		fmt.Print(service.FormatHumanResult(res))
	}
	return 0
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
