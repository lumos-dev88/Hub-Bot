package server

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"runtime/debug"
	"strconv"
	"strings"
	"time"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/runtime"
)

type requestIDCtxKey struct{}

var validRequestIDRe = regexp.MustCompile(`^[A-Za-z0-9._-]{4,64}$`)

// RequestIDFromContext returns the request ID bound to ctx.
func RequestIDFromContext(ctx context.Context) string {
	if v, ok := ctx.Value(requestIDCtxKey{}).(string); ok && v != "" {
		return v
	}
	return generateRequestID()
}

func resolveRequestID(r *http.Request) string {
	raw := strings.TrimSpace(r.Header.Get("X-Request-Id"))
	if validRequestIDRe.MatchString(raw) {
		return raw
	}
	return generateRequestID()
}

func generateRequestID() string {
	var b [3]byte
	_, _ = rand.Read(b[:])
	return "req_" + strconv.FormatInt(time.Now().UnixMilli(), 36) + "_" + hex.EncodeToString(b[:])
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (sr *statusRecorder) WriteHeader(code int) {
	sr.status = code
	sr.ResponseWriter.WriteHeader(code)
}

func (sr *statusRecorder) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	hj, ok := sr.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, errors.New("response writer does not support hijacking")
	}
	return hj.Hijack()
}

func (sr *statusRecorder) Flush() {
	if fl, ok := sr.ResponseWriter.(http.Flusher); ok {
		fl.Flush()
	}
}

// recoveryMiddleware sits outermost to convert panics into structured 500 ApiEnvelope JSON.
func recoveryMiddleware(logger *runtime.Logger) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			defer func() {
				if rec := recover(); rec != nil {
					reqID := RequestIDFromContext(r.Context())
					if logger != nil {
						logger.Error("http", "", fmt.Sprintf("panic recovered (req=%s path=%s): %v\n%s", reqID, r.URL.Path, rec, string(debug.Stack())))
					}
					writeError(w, r, domain.InternalError("internal server error", nil))
				}
			}()
			next.ServeHTTP(w, r)
		})
	}
}

// requestIDMiddleware sanitizes or generates X-Request-Id and binds it to ctx + response header.
func requestIDMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reqID := resolveRequestID(r)
		w.Header().Set("X-Request-Id", reqID)
		ctx := context.WithValue(r.Context(), requestIDCtxKey{}, reqID)
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

// accessLogMiddleware logs HTTP requests without leaking sensitive headers, queries, or bodies.
func accessLogMiddleware(logger *runtime.Logger) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if logger == nil {
				next.ServeHTTP(w, r)
				return
			}
			started := time.Now()
			rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
			next.ServeHTTP(rec, r)

			dur := time.Since(started).Milliseconds()
			reqID := RequestIDFromContext(r.Context())
			level := domain.LogInfo
			switch {
			case rec.status >= 500:
				level = domain.LogError
			case rec.status >= 400:
				level = domain.LogWarn
			case r.Method == http.MethodGet && r.URL.Path == "/health" && rec.status == http.StatusOK:
				level = domain.LogDebug
			}
			logger.Log(level, "http", "", fmt.Sprintf("%s %s -> %d (%dms, req=%s)", r.Method, r.URL.Path, rec.status, dur, reqID))
		})
	}
}

// isAllowedOrigin restricts browser cross-origin access to same-origin, loopback (localhost/127.0.0.1/::1),
// or Wails desktop origins to prevent drive-by browser CSRF/CSWSH against local control endpoints.
func isAllowedOrigin(origin string, reqHost string) bool {
	u, err := url.Parse(strings.TrimSpace(origin))
	if err != nil {
		return false
	}
	if strings.EqualFold(u.Scheme, "wails") {
		return true
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return false
	}
	if reqHost != "" && strings.EqualFold(u.Host, reqHost) {
		return true
	}
	host := strings.ToLower(u.Hostname())
	return host == "localhost" || host == "127.0.0.1" || host == "::1"
}

// corsMiddleware permits local control UI requests, exposes X-Request-Id, and blocks foreign browser origins on /api/* and /ws.
func corsMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := strings.TrimSpace(r.Header.Get("Origin"))
		if origin != "" {
			if !isAllowedOrigin(origin, r.Host) {
				p := r.URL.Path
				if p == "/ws" || strings.HasPrefix(p, "/api/") || strings.HasPrefix(p, "/mcp/") || r.Method == http.MethodOptions {
					writeError(w, r, domain.ForbiddenError("cross-origin request blocked"))
					return
				}
			} else {
				w.Header().Set("Access-Control-Allow-Origin", origin)
				w.Header().Set("Vary", "Origin")
				w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
				w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Request-Id")
				w.Header().Set("Access-Control-Expose-Headers", "X-Request-Id")
			}
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// authMiddleware enforces optional --api-token Bearer authentication on /api/* and /ws.
// /mcp/bots/* bypasses external --api-token and is authenticated strictly via per-process
// localMcpSecret inside handleBotMCP.
func authMiddleware(apiToken string) func(http.Handler) http.Handler {
	expected := strings.TrimSpace(apiToken)
	return func(next http.Handler) http.Handler {
		if expected == "" {
			return next
		}
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			p := r.URL.Path
			if strings.HasPrefix(p, "/mcp/") {
				next.ServeHTTP(w, r)
				return
			}
			needsAuth := p == "/ws" || strings.HasPrefix(p, "/api/")
			if !needsAuth {
				next.ServeHTTP(w, r)
				return
			}

			var provided string
			authHeader := strings.TrimSpace(r.Header.Get("Authorization"))
			if len(authHeader) > 7 && strings.EqualFold(authHeader[:7], "Bearer ") {
				provided = strings.TrimSpace(authHeader[7:])
			} else if p == "/ws" {
				// Browser WebSocket API cannot set custom Authorization headers; allow query fallback on /ws only.
				provided = strings.TrimSpace(r.URL.Query().Get("token"))
			}

			if len(provided) == 0 || subtle.ConstantTimeCompare([]byte(provided), []byte(expected)) != 1 {
				writeError(w, r, domain.UnauthorizedError("invalid or missing bearer token"))
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}
