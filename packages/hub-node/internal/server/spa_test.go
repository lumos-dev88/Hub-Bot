package server

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/webui"
)

func TestSPAHandlerEmbeddedFSServingHeadersTraversalAndIsolation(t *testing.T) {
	const (
		embeddedHTML = "<!doctype html><html><body>embedded-hub-node-spa</body></html>"
		assetJS      = "export const version = 'embedded-123';"
		assetCSS     = "body { color: #1d1d1f; }"
	)
	memFS := fstest.MapFS{
		"index.html":          {Data: []byte(embeddedHTML)},
		"assets/app-123.js":   {Data: []byte(assetJS)},
		"assets/app-123.css":  {Data: []byte(assetCSS)},
		"favicon.svg":         {Data: []byte("<svg xmlns='http://www.w3.org/2000/svg'></svg>")},
		"nested/plain-no-ext": {Data: []byte("plain text file content")},
	}

	h := spaHandlerWithFS("", memFS)

	// 1. HTML entry points & SPA fallback routes get strict no-cache headers
	for _, target := range []string{"/", "/index.html", "/bots/nbot-1", "/settings/diagnostics"} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, target, nil)
		h.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s: expected 200, got %d (%s)", target, rec.Code, rec.Body.String())
		}
		if !strings.Contains(rec.Header().Get("Content-Type"), "text/html") {
			t.Fatalf("GET %s: expected text/html, got %q", target, rec.Header().Get("Content-Type"))
		}
		if cc := rec.Header().Get("Cache-Control"); cc != "no-cache, no-store, must-revalidate" {
			t.Fatalf("GET %s: unexpected Cache-Control %q", target, cc)
		}
		if rec.Header().Get("Pragma") != "no-cache" || rec.Header().Get("Expires") != "0" {
			t.Fatalf("GET %s: expected Pragma=no-cache and Expires=0, got pragma=%q expires=%q", target, rec.Header().Get("Pragma"), rec.Header().Get("Expires"))
		}
		if rec.Body.String() != embeddedHTML {
			t.Fatalf("GET %s: unexpected body %q", target, rec.Body.String())
		}
	}

	// 2. HEAD on / and /assets/app-123.js returns headers + Content-Length with empty body
	for _, tc := range []struct {
		path   string
		expect string
		cc     string
	}{
		{path: "/", expect: "text/html", cc: "no-cache, no-store, must-revalidate"},
		{path: "/assets/app-123.js", expect: "javascript", cc: "public, max-age=31536000, immutable"},
	} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodHead, tc.path, nil)
		h.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Fatalf("HEAD %s: expected 200, got %d", tc.path, rec.Code)
		}
		if !strings.Contains(rec.Header().Get("Content-Type"), tc.expect) {
			t.Fatalf("HEAD %s: expected Content-Type containing %q, got %q", tc.path, tc.expect, rec.Header().Get("Content-Type"))
		}
		if rec.Header().Get("Cache-Control") != tc.cc {
			t.Fatalf("HEAD %s: expected Cache-Control %q, got %q", tc.path, tc.cc, rec.Header().Get("Cache-Control"))
		}
		if rec.Body.Len() != 0 {
			t.Fatalf("HEAD %s: expected empty body, got %d bytes", tc.path, rec.Body.Len())
		}
	}

	// 3. Static /assets/* files get immutable cache headers & accurate Content-Type
	recJS := httptest.NewRecorder()
	h.ServeHTTP(recJS, httptest.NewRequest(http.MethodGet, "/assets/app-123.js", nil))
	if recJS.Code != http.StatusOK || recJS.Body.String() != assetJS {
		t.Fatalf("GET /assets/app-123.js failed: %d %q", recJS.Code, recJS.Body.String())
	}
	if recJS.Header().Get("Cache-Control") != "public, max-age=31536000, immutable" {
		t.Fatalf("expected immutable Cache-Control on /assets/app-123.js, got %q", recJS.Header().Get("Cache-Control"))
	}
	if !strings.Contains(recJS.Header().Get("Content-Type"), "javascript") {
		t.Fatalf("expected javascript Content-Type, got %q", recJS.Header().Get("Content-Type"))
	}

	// File without extension uses http.DetectContentType fallback
	recPlain := httptest.NewRecorder()
	h.ServeHTTP(recPlain, httptest.NewRequest(http.MethodGet, "/nested/plain-no-ext", nil))
	if recPlain.Code != http.StatusOK || !strings.Contains(recPlain.Header().Get("Content-Type"), "text/plain") {
		t.Fatalf("GET /nested/plain-no-ext failed: %d %q", recPlain.Code, recPlain.Header().Get("Content-Type"))
	}

	// 4. Path traversal & forbidden routes (/api/*, /ws, /mcp/*) & non-GET/HEAD return JSON 404
	for _, tc := range []struct {
		method string
		target string
	}{
		{http.MethodGet, "/api"},
		{http.MethodGet, "/api/unknown"},
		{http.MethodGet, "/ws"},
		{http.MethodGet, "/mcp"},
		{http.MethodGet, "/mcp/bots/bot-1"},
		{http.MethodPost, "/"},
		{http.MethodDelete, "/assets/app-123.js"},
		{http.MethodGet, "/../etc/passwd"},
		{http.MethodGet, "/assets/../../secret.txt"},
		{http.MethodGet, "/assets/%2e%2e/secret.txt"},
	} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(tc.method, tc.target, nil)
		h.ServeHTTP(rec, req)
		assertJSONRouteNotFound(t, tc.method+" "+tc.target, rec)
	}
}

func TestSPAHandlerDiskWebDistOverridesEmbeddedFS(t *testing.T) {
	diskDir := t.TempDir()
	const diskHTML = "<!doctype html><html><body>disk-override-spa</body></html>"
	if err := os.WriteFile(filepath.Join(diskDir, "index.html"), []byte(diskHTML), 0o600); err != nil {
		t.Fatalf("write disk index.html: %v", err)
	}

	embeddedFS := fstest.MapFS{
		"index.html": {Data: []byte("<!doctype html><html><body>embedded-fallback</body></html>")},
	}

	h := spaHandlerWithFS(diskDir, embeddedFS)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
	if rec.Code != http.StatusOK || rec.Body.String() != diskHTML {
		t.Fatalf("expected --web-dist to override embedded FS, got %d %q", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Cache-Control") != "no-cache, no-store, must-revalidate" {
		t.Fatalf("expected no-cache headers on disk override, got %q", rec.Header().Get("Cache-Control"))
	}
}

func TestSPAHandlerPlaceholderOnlyEmbeddedFSReturns404(t *testing.T) {
	placeholderOnly := fstest.MapFS{
		".gitkeep": {Data: []byte("")},
	}

	h := spaHandlerWithFS("", placeholderOnly)
	for _, target := range []string{"/", "/index.html", "/settings"} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, target, nil))
		assertJSONRouteNotFound(t, "GET "+target, rec)
	}
}

func TestSPAHandlerRealEmbeddedBundleWhenSynced(t *testing.T) {
	_, hasEmbedded := webui.EmbeddedDistFS()
	if !hasEmbedded {
		t.Skip("internal/webui/dist/index.html not synced (clean git state)")
	}

	ts, _ := newTestServer(t, "", "")
	resp, err := http.Get(ts.URL + "/")
	if err != nil {
		t.Fatalf("GET /: %v", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK || !strings.Contains(resp.Header.Get("Content-Type"), "text/html") {
		t.Fatalf("expected embedded SPA 200 HTML, got %d %q", resp.StatusCode, resp.Header.Get("Content-Type"))
	}
	if resp.Header.Get("Cache-Control") != "no-cache, no-store, must-revalidate" {
		t.Fatalf("expected no-cache header on embedded /, got %q", resp.Header.Get("Cache-Control"))
	}
	if !strings.Contains(strings.ToLower(string(body)), "<html") && !strings.Contains(strings.ToLower(string(body)), "<!doctype") {
		t.Fatalf("unexpected embedded HTML body: %q", string(body))
	}
}

func assertJSONRouteNotFound(t *testing.T, label string, rec *httptest.ResponseRecorder) {
	t.Helper()
	if rec.Code != http.StatusNotFound {
		t.Fatalf("%s: expected 404, got %d (%s)", label, rec.Code, rec.Body.String())
	}
	var env map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
		t.Fatalf("%s: expected JSON ApiEnvelope, got err=%v body=%q", label, err, rec.Body.String())
	}
	if env["ok"] != false {
		t.Fatalf("%s: expected ok=false, got %+v", label, env)
	}
	errObj, _ := env["error"].(map[string]any)
	if errObj["code"] != string(domain.ErrRouteNotFound) {
		t.Fatalf("%s: expected ROUTE_NOT_FOUND, got %+v", label, env)
	}
}
