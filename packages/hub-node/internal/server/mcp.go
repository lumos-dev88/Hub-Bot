package server

import (
	"bytes"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strings"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/uplink"
)

var validMCPBotIDRe = regexp.MustCompile(`^[A-Za-z0-9._-]{1,128}$`)

func writeJSONRPCError(w http.ResponseWriter, r *http.Request, httpStatus int, id json.RawMessage, code int, message string) {
	reqID := RequestIDFromContext(r.Context())
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Request-Id", reqID)
	w.WriteHeader(httpStatus)

	var idVal any
	if len(bytes.TrimSpace(id)) > 0 {
		idVal = json.RawMessage(bytes.TrimSpace(id))
	}
	_ = json.NewEncoder(w).Encode(map[string]any{
		"jsonrpc": "2.0",
		"id":      idVal,
		"error": map[string]any{
			"code":    code,
			"message": message,
		},
	})
}

func extractJSONRPCMeta(body []byte) (id json.RawMessage, hasID bool, isNotification bool) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil, false, false
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &obj); err != nil {
		return nil, false, false
	}
	rawID, ok := obj["id"]
	if ok && len(bytes.TrimSpace(rawID)) > 0 {
		return rawID, true, false
	}
	if _, hasMethod := obj["method"]; hasMethod {
		return nil, false, true
	}
	return nil, false, false
}

// handleBotMCP exposes local loopback Streamable HTTP MCP endpoints (POST/DELETE /mcp/bots/{botId})
// authenticated strictly by the ephemeral in-memory localMcpSecret and tunneled over /ws/node.
func (s *Server) handleBotMCP(w http.ResponseWriter, r *http.Request) {
	expectedSecret := strings.TrimSpace(s.manager.LocalMCPSecret())
	authHeader := strings.TrimSpace(r.Header.Get("Authorization"))
	var provided string
	if len(authHeader) > 7 && strings.EqualFold(authHeader[:7], "Bearer ") {
		provided = strings.TrimSpace(authHeader[7:])
	}
	if expectedSecret == "" || provided == "" || subtle.ConstantTimeCompare([]byte(provided), []byte(expectedSecret)) != 1 {
		writeJSONRPCError(w, r, http.StatusUnauthorized, nil, -32001, "UNAUTHORIZED: invalid or missing local MCP token")
		return
	}

	botID := strings.TrimSpace(r.PathValue("botId"))
	if !validMCPBotIDRe.MatchString(botID) {
		writeJSONRPCError(w, r, http.StatusBadRequest, nil, -32600, "INVALID_REQUEST: invalid botId")
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, uplink.MaxMCPPayloadBytes)
	rawBody, err := io.ReadAll(r.Body)
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeJSONRPCError(w, r, http.StatusRequestEntityTooLarge, nil, -32000, "request payload exceeds 4MiB limit")
			return
		}
		writeJSONRPCError(w, r, http.StatusBadRequest, nil, -32700, "failed to read request body")
		return
	}

	trimmedBody := bytes.TrimSpace(rawBody)
	if r.Method == http.MethodPost {
		if len(trimmedBody) == 0 || !json.Valid(trimmedBody) {
			writeJSONRPCError(w, r, http.StatusBadRequest, nil, -32700, "Parse error: invalid JSON body")
			return
		}
	}

	rpcID, _, isNotif := extractJSONRPCMeta(trimmedBody)

	status, respBody, err := s.manager.ProxyMCPRequest(r.Context(), botID, r.Method, trimmedBody)
	if err != nil {
		if errors.Is(err, uplink.ErrMCPPayloadTooLarge) {
			writeJSONRPCError(w, r, http.StatusRequestEntityTooLarge, rpcID, -32000, err.Error())
			return
		}
		if r.Method == http.MethodPost && isNotif {
			w.Header().Set("X-Request-Id", RequestIDFromContext(r.Context()))
			w.WriteHeader(http.StatusAccepted)
			return
		}
		msg := err.Error()
		if errors.Is(err, uplink.ErrUplinkOffline) {
			msg = "hub uplink offline"
		}
		writeJSONRPCError(w, r, http.StatusServiceUnavailable, rpcID, -32003, msg)
		return
	}

	if status <= 0 {
		status = http.StatusOK
	}
	w.Header().Set("X-Request-Id", RequestIDFromContext(r.Context()))
	if status == http.StatusAccepted || status == http.StatusNoContent || len(bytes.TrimSpace(respBody)) == 0 {
		w.WriteHeader(status)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(respBody)
}
