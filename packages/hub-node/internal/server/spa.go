package server

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
)

// spaHandler serves static assets from distDir with index.html fallback for SPA routes,
// while strictly guaranteeing /api/* and /ws are never swallowed.
func spaHandler(distDir string) http.Handler {
	var cleanedRoot string
	if trimmed := strings.TrimSpace(distDir); trimmed != "" {
		if abs, err := filepath.Abs(trimmed); err == nil {
			cleanedRoot = abs
		}
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		if p == "/ws" || strings.HasPrefix(p, "/api/") || p == "/api" || strings.HasPrefix(p, "/mcp/") || p == "/mcp" {
			writeError(w, r, domain.RouteNotFoundError(p))
			return
		}
		if cleanedRoot == "" {
			writeError(w, r, domain.RouteNotFoundError(p))
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			writeError(w, r, domain.RouteNotFoundError(p))
			return
		}

		rel := strings.TrimPrefix(filepath.Clean("/"+p), "/")
		candidate := filepath.Join(cleanedRoot, rel)
		if !isWithinRoot(cleanedRoot, candidate) {
			writeError(w, r, domain.RouteNotFoundError(p))
			return
		}

		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			if strings.HasPrefix(p, "/assets/") {
				w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
			} else if strings.EqualFold(filepath.Base(candidate), "index.html") {
				setNoCacheHTMLHeaders(w)
			}
			http.ServeFile(w, r, candidate)
			return
		}

		// SPA fallback to index.html
		indexPath := filepath.Join(cleanedRoot, "index.html")
		if info, err := os.Stat(indexPath); err == nil && !info.IsDir() {
			setNoCacheHTMLHeaders(w)
			http.ServeFile(w, r, indexPath)
			return
		}
		writeError(w, r, domain.RouteNotFoundError(p))
	})
}

func setNoCacheHTMLHeaders(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
	w.Header().Set("Pragma", "no-cache")
	w.Header().Set("Expires", "0")
}

func isWithinRoot(root, target string) bool {
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}
