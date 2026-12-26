package server

import (
	"net/http"
	"strconv"
	"strings"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/runtime"
)

// Options configures the local HTTP/WS control plane server.
type Options struct {
	Manager  *runtime.Manager
	APIToken string
	WebDist  string
}

// Server exposes REST endpoints, a single multiplexed /ws endpoint, and optional --web-dist SPA hosting.
type Server struct {
	manager  *runtime.Manager
	apiToken string
	webDist  string
	handler  http.Handler
}

func New(opts Options) *Server {
	s := &Server{
		manager:  opts.Manager,
		apiToken: strings.TrimSpace(opts.APIToken),
		webDist:  strings.TrimSpace(opts.WebDist),
	}

	mux := http.NewServeMux()

	// Health & Node info/config
	mux.HandleFunc("GET /health", s.handleHealth)
	mux.HandleFunc("GET /api/node/info", s.handleNodeInfo)
	mux.HandleFunc("GET /api/node/diagnostics", s.handleNodeDiagnostics)
	mux.HandleFunc("PUT /api/node/config", s.handleUpdateNodeConfig)
	mux.HandleFunc("POST /api/node/uplink/reconnect", s.handleUplinkReconnect)

	// Multi-Bot CRUD & lifecycle
	mux.HandleFunc("GET /api/bots", s.handleListBots)
	mux.HandleFunc("POST /api/bots", s.handleCreateBot)
	mux.HandleFunc("PATCH /api/bots/{id}", s.handleUpdateBot)
	mux.HandleFunc("DELETE /api/bots/{id}", s.handleDeleteBot)
	mux.HandleFunc("POST /api/bots/{id}/start", s.handleStartBot)
	mux.HandleFunc("POST /api/bots/{id}/stop", s.handleStopBot)
	mux.HandleFunc("POST /api/bots/{id}/restart", s.handleRestartBot)
	mux.HandleFunc("POST /api/bots/{id}/interrupt", s.handleInterruptBot)
	mux.HandleFunc("GET /api/bots/{id}/messages", s.handleGetMessages)
	mux.HandleFunc("POST /api/bots/{id}/prompt", s.handlePromptBot)
	mux.HandleFunc("GET /api/bots/{id}/changes", s.handleInspectChanges)
	mux.HandleFunc("GET /api/bots/{id}/files", s.handleListFiles)
	mux.HandleFunc("GET /api/bots/{id}/file", s.handleReadFile)
	mux.HandleFunc("GET /api/bots/{id}/grep", s.handleGrepFiles)

	// Local realtime logs
	mux.HandleFunc("GET /api/logs", s.handleGetLogs)

	// Local unified MCP proxy endpoints (authenticated via ephemeral localMcpSecret, tunneled via /ws/node)
	mux.HandleFunc("POST /mcp/bots/{botId}", s.handleBotMCP)
	mux.HandleFunc("DELETE /mcp/bots/{botId}", s.handleBotMCP)

	// Single multiplexed WebSocket (zero SSE)
	mux.HandleFunc("GET /ws", s.handleWS)

	// Catch-all for unknown /api/* routes (always JSON ApiEnvelope 404)
	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		writeError(w, r, domain.RouteNotFoundError(r.URL.Path))
	})

	// Optional --web-dist SPA hosting
	mux.Handle("/", spaHandler(s.webDist))

	// Standard onion middleware order: Recovery -> RequestID -> AccessLog -> CORS -> Auth -> Mux
	var h http.Handler = mux
	h = authMiddleware(s.apiToken)(h)
	h = corsMiddleware(h)
	h = accessLogMiddleware(s.manager.Logger())(h)
	h = requestIDMiddleware(h)
	h = recoveryMiddleware(s.manager.Logger())(h)
	s.handler = h
	return s
}

func (s *Server) Handler() http.Handler {
	return s.handler
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	writeOK(w, r, http.StatusOK, s.manager.HealthInfo())
}

func (s *Server) handleNodeInfo(w http.ResponseWriter, r *http.Request) {
	writeOK(w, r, http.StatusOK, s.manager.NodeInfo())
}

func (s *Server) handleNodeDiagnostics(w http.ResponseWriter, r *http.Request) {
	writeOK(w, r, http.StatusOK, s.manager.Diagnostics(s.apiToken))
}

func (s *Server) handleUpdateNodeConfig(w http.ResponseWriter, r *http.Request) {
	var patch domain.NodeConfigPatch
	if err := decodeJSONBody(w, r, &patch); err != nil {
		writeError(w, r, err)
		return
	}
	info, err := s.manager.UpdateNodeConfig(patch)
	if err != nil {
		writeError(w, r, err)
		return
	}
	writeOK(w, r, http.StatusOK, info)
}

func (s *Server) handleUplinkReconnect(w http.ResponseWriter, r *http.Request) {
	status := s.manager.ReconnectUplink()
	writeOK(w, r, http.StatusOK, map[string]any{
		"accepted": true,
		"status":   status,
	})
}

func (s *Server) handleListBots(w http.ResponseWriter, r *http.Request) {
	bots := s.manager.ListBots()
	if bots == nil {
		bots = []domain.NodeBotView{}
	}
	writeOK(w, r, http.StatusOK, map[string]any{
		"bots": bots,
	})
}

func (s *Server) handleCreateBot(w http.ResponseWriter, r *http.Request) {
	var req domain.CreateBotRequest
	if err := decodeJSONBody(w, r, &req); err != nil {
		writeError(w, r, err)
		return
	}
	view, err := s.manager.CreateBot(req)
	if err != nil {
		writeError(w, r, err)
		return
	}
	writeOK(w, r, http.StatusCreated, view)
}

func (s *Server) handleUpdateBot(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var req domain.UpdateBotRequest
	if err := decodeJSONBody(w, r, &req); err != nil {
		writeError(w, r, err)
		return
	}
	view, err := s.manager.UpdateBot(r.Context(), id, req)
	if err != nil {
		writeError(w, r, err)
		return
	}
	writeOK(w, r, http.StatusOK, view)
}

func (s *Server) handleDeleteBot(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := s.manager.DeleteBot(r.Context(), id); err != nil {
		writeError(w, r, err)
		return
	}
	writeOK(w, r, http.StatusOK, map[string]any{
		"deleted": true,
		"id":      id,
	})
}

func (s *Server) handleStartBot(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	view, err := s.manager.StartBot(r.Context(), id)
	if err != nil {
		writeError(w, r, err)
		return
	}
	writeOK(w, r, http.StatusOK, view)
}

func (s *Server) handleStopBot(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	view, err := s.manager.StopBot(r.Context(), id)
	if err != nil {
		writeError(w, r, err)
		return
	}
	writeOK(w, r, http.StatusOK, view)
}

func (s *Server) handleRestartBot(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	view, err := s.manager.RestartBot(r.Context(), id)
	if err != nil {
		writeError(w, r, err)
		return
	}
	writeOK(w, r, http.StatusOK, view)
}

func (s *Server) handleInterruptBot(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	interrupted, err := s.manager.InterruptBot(r.Context(), id)
	if err != nil {
		writeError(w, r, err)
		return
	}
	writeOK(w, r, http.StatusOK, map[string]any{
		"interrupted": interrupted,
	})
}

func (s *Server) handleGetMessages(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	limit := 100
	if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
		parsed, err := strconv.Atoi(raw)
		if err != nil || parsed <= 0 {
			writeError(w, r, domain.ValidationError("invalid limit parameter", map[string]any{"field": "limit"}))
			return
		}
		limit = parsed
	}
	msgs, err := s.manager.GetMessages(id, limit)
	if err != nil {
		writeError(w, r, err)
		return
	}
	if msgs == nil {
		msgs = []domain.NodeChatMessage{}
	}
	writeOK(w, r, http.StatusOK, map[string]any{
		"botId":    id,
		"messages": msgs,
	})
}

func (s *Server) handlePromptBot(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var body struct {
		Text string `json:"text"`
	}
	if err := decodeJSONBody(w, r, &body); err != nil {
		writeError(w, r, err)
		return
	}
	turnID, err := s.manager.EnqueuePrompt(id, body.Text)
	if err != nil {
		writeError(w, r, err)
		return
	}
	writeOK(w, r, http.StatusAccepted, map[string]any{
		"turnId":   turnID,
		"botId":    id,
		"accepted": true,
	})
}

func (s *Server) handleGetLogs(w http.ResponseWriter, r *http.Request) {
	limit := 200
	if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
		parsed, err := strconv.Atoi(raw)
		if err != nil || parsed <= 0 {
			writeError(w, r, domain.ValidationError("invalid limit parameter", map[string]any{"field": "limit"}))
			return
		}
		limit = parsed
	}
	botID := r.URL.Query().Get("botId")
	level := r.URL.Query().Get("level")
	entries := s.manager.Logger().Query(limit, botID, level)
	if entries == nil {
		entries = []domain.NodeLogEntry{}
	}
	writeOK(w, r, http.StatusOK, map[string]any{
		"entries": entries,
	})
}

func (s *Server) handleInspectChanges(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	q := r.URL.Query()
	refreshRaw := strings.ToLower(strings.TrimSpace(q.Get("refreshBaseline")))
	refresh := refreshRaw == "true" || refreshRaw == "1"
	res, err := s.manager.InspectChanges(r.Context(), id, domain.InspectChangesRequest{
		Path:            q.Get("path"),
		RefreshBaseline: refresh,
	})
	if err != nil {
		writeError(w, r, err)
		return
	}
	writeOK(w, r, http.StatusOK, res)
}

func (s *Server) handleListFiles(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	q := r.URL.Query()
	maxDepth := 0
	if raw := strings.TrimSpace(q.Get("maxDepth")); raw != "" {
		parsed, err := strconv.Atoi(raw)
		if err != nil || parsed < 0 {
			writeError(w, r, domain.ValidationError("invalid maxDepth parameter", map[string]any{"field": "maxDepth"}))
			return
		}
		maxDepth = parsed
	}
	res, err := s.manager.ListFiles(r.Context(), id, q.Get("path"), maxDepth)
	if err != nil {
		writeError(w, r, err)
		return
	}
	writeOK(w, r, http.StatusOK, res)
}

func (s *Server) handleReadFile(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	q := r.URL.Query()
	var startLine, endLine int
	if raw := strings.TrimSpace(q.Get("startLine")); raw != "" {
		parsed, err := strconv.Atoi(raw)
		if err != nil || parsed < 0 {
			writeError(w, r, domain.ValidationError("invalid startLine parameter", map[string]any{"field": "startLine"}))
			return
		}
		startLine = parsed
	}
	if raw := strings.TrimSpace(q.Get("endLine")); raw != "" {
		parsed, err := strconv.Atoi(raw)
		if err != nil || parsed < 0 {
			writeError(w, r, domain.ValidationError("invalid endLine parameter", map[string]any{"field": "endLine"}))
			return
		}
		endLine = parsed
	}
	res, err := s.manager.ReadFile(r.Context(), id, q.Get("path"), startLine, endLine)
	if err != nil {
		writeError(w, r, err)
		return
	}
	writeOK(w, r, http.StatusOK, res)
}

func (s *Server) handleGrepFiles(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	q := r.URL.Query()
	maxResults := 0
	if raw := strings.TrimSpace(q.Get("maxResults")); raw != "" {
		parsed, err := strconv.Atoi(raw)
		if err != nil || parsed < 0 {
			writeError(w, r, domain.ValidationError("invalid maxResults parameter", map[string]any{"field": "maxResults"}))
			return
		}
		maxResults = parsed
	}
	res, err := s.manager.GrepFiles(r.Context(), id, q.Get("query"), q.Get("path"), maxResults)
	if err != nil {
		writeError(w, r, err)
		return
	}
	writeOK(w, r, http.StatusOK, res)
}
