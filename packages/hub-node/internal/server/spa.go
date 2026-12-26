package server

import (
	"io/fs"
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/webui"
)

// spaHandler serves static assets from --web-dist when provided, otherwise falls back
// to the go:embed hub-node-web dist bundle (when synced at build time), while strictly
// guaranteeing /api/*, /ws, and /mcp/* are never swallowed.
func spaHandler(distDir string) http.Handler {
	embedded, _ := webui.EmbeddedDistFS()
	return spaHandlerWithFS(distDir, embedded)
}

func spaHandlerWithFS(distDir string, embeddedFS fs.FS) http.Handler {
	var cleanedRoot string
	if trimmed := strings.TrimSpace(distDir); trimmed != "" {
		if abs, err := filepath.Abs(trimmed); err == nil {
			cleanedRoot = abs
		}
	}
	validEmbedded, _ := webui.DistFSFrom(embeddedFS)

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		if p == "/ws" || strings.HasPrefix(p, "/api/") || p == "/api" || strings.HasPrefix(p, "/mcp/") || p == "/mcp" {
			writeError(w, r, domain.RouteNotFoundError(p))
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			writeError(w, r, domain.RouteNotFoundError(p))
			return
		}
		if hasPathTraversalSegment(p) {
			writeError(w, r, domain.RouteNotFoundError(p))
			return
		}

		// High-priority override: explicit --web-dist / HUB_NODE_WEB_DIST directory on disk.
		if cleanedRoot != "" {
			serveDiskSPA(w, r, cleanedRoot, p)
			return
		}

		// Default single-binary mode: embedded hub-node-web dist FS.
		if validEmbedded != nil {
			serveEmbeddedSPA(w, r, validEmbedded, p)
			return
		}

		writeError(w, r, domain.RouteNotFoundError(p))
	})
}

func serveDiskSPA(w http.ResponseWriter, r *http.Request, cleanedRoot, p string) {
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
}

func serveEmbeddedSPA(w http.ResponseWriter, r *http.Request, embeddedFS fs.FS, p string) {
	cleanPath := path.Clean("/" + p)
	rel := strings.TrimPrefix(cleanPath, "/")

	if rel != "" && fs.ValidPath(rel) {
		if info, err := fs.Stat(embeddedFS, rel); err == nil && !info.IsDir() {
			data, readErr := fs.ReadFile(embeddedFS, rel)
			if readErr == nil {
				if strings.HasPrefix(cleanPath, "/assets/") {
					w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
				} else if strings.EqualFold(path.Base(rel), "index.html") {
					setNoCacheHTMLHeaders(w)
				}
				writeEmbeddedPayload(w, r, rel, data)
				return
			}
		}
	}

	// SPA fallback to embedded index.html
	indexData, err := fs.ReadFile(embeddedFS, "index.html")
	if err != nil {
		writeError(w, r, domain.RouteNotFoundError(p))
		return
	}
	setNoCacheHTMLHeaders(w)
	writeEmbeddedPayload(w, r, "index.html", indexData)
}

func writeEmbeddedPayload(w http.ResponseWriter, r *http.Request, name string, data []byte) {
	contentType := mime.TypeByExtension(path.Ext(name))
	if contentType == "" {
		contentType = http.DetectContentType(data)
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(data)
	}
}

func hasPathTraversalSegment(rawPath string) bool {
	if strings.ContainsRune(rawPath, '\\') || strings.ContainsRune(rawPath, '\x00') {
		return true
	}
	for _, seg := range strings.Split(rawPath, "/") {
		if seg == ".." {
			return true
		}
	}
	return false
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
