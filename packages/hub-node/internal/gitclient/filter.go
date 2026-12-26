package gitclient

import (
	"bytes"
	"fmt"
	"net/url"
	"path"
	"regexp"
	"strings"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
)

const (
	// DefaultRemoteName is the isolated internal Git remote name (never touches user's "origin").
	DefaultRemoteName = "hub-internal"
	// MaxCommitFileBytes is the 5 MB hard cap for auto-staging files in git_push_branch.
	MaxCommitFileBytes = 5 * 1024 * 1024
)

var ignoredDirNames = map[string]struct{}{
	".git":         {},
	"node_modules": {},
	"dist":         {},
	"build":        {},
	".next":        {},
	".turbo":       {},
	"vendor":       {},
	"target":       {},
	"__pycache__":  {},
	".venv":        {},
}

var (
	validBotBranchRe = regexp.MustCompile(`^bot/[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$`)
	validRemoteRe    = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
)

// IsIgnoredDir returns true for heavy dependency/build directories skipped during scans.
func IsIgnoredDir(name string) bool {
	_, ok := ignoredDirNames[name]
	return ok
}

// IsSensitivePath returns true when relPath matches the contract's sensitive file blacklist:
// .env, .env.* (case-insensitive), *.key, *.pem, *.p12, *.pfx, id_rsa*, id_ed25519*,
// .npmrc, .netrc, and .git/config.
func IsSensitivePath(relPath string) bool {
	norm := strings.ReplaceAll(strings.TrimSpace(relPath), "\\", "/")
	norm = strings.TrimPrefix(norm, "./")
	norm = strings.TrimPrefix(norm, "/")
	if norm == "" {
		return false
	}
	lower := strings.ToLower(norm)
	if lower == ".git/config" || strings.HasSuffix(lower, "/.git/config") {
		return true
	}

	base := strings.ToLower(path.Base(norm))
	if base == ".env" || strings.HasPrefix(base, ".env.") {
		return true
	}
	if base == ".npmrc" || base == ".netrc" {
		return true
	}
	if strings.HasPrefix(base, "id_rsa") || strings.HasPrefix(base, "id_ed25519") {
		return true
	}
	for _, ext := range []string{".key", ".pem", ".p12", ".pfx"} {
		if strings.HasSuffix(base, ext) {
			return true
		}
	}
	return false
}

// HasIgnoredDirSegment returns true if any directory segment in relPath is in the ignored set.
func HasIgnoredDirSegment(relPath string) bool {
	norm := strings.ReplaceAll(relPath, "\\", "/")
	parts := strings.Split(norm, "/")
	for i := 0; i < len(parts)-1; i++ {
		if IsIgnoredDir(parts[i]) {
			return true
		}
	}
	return false
}

// ValidateBotBranch strictly enforces bot/* branch naming and blocks illegal Git ref characters.
func ValidateBotBranch(branch string) error {
	trimmed := strings.TrimSpace(branch)
	if !validBotBranchRe.MatchString(trimmed) {
		return domain.ValidationError(
			"branch must start with \"bot/\" and contain only safe ref characters",
			map[string]any{"field": "branch"},
		)
	}
	if strings.Contains(trimmed, "..") ||
		strings.Contains(trimmed, "//") ||
		strings.Contains(trimmed, "@{") ||
		strings.HasSuffix(trimmed, "/") ||
		strings.HasSuffix(trimmed, ".") ||
		strings.HasSuffix(trimmed, ".lock") {
		return domain.ValidationError(
			"branch contains forbidden git ref sequence",
			map[string]any{"field": "branch"},
		)
	}
	return nil
}

// ValidateRemoteName returns DefaultRemoteName if empty, or validates a safe remote name.
func ValidateRemoteName(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return DefaultRemoteName, nil
	}
	if !validRemoteRe.MatchString(trimmed) || strings.Contains(trimmed, "..") {
		return "", domain.ValidationError("invalid remoteName", map[string]any{"field": "remoteName"})
	}
	return trimmed, nil
}

// NormalizeHubBaseURL converts hubUplink.hubUrl (ws(s)://.../ws/node or http(s)://...) into an http(s):// origin URL.
func NormalizeHubBaseURL(hubURL string) (*url.URL, error) {
	trimmed := strings.TrimSpace(hubURL)
	if trimmed == "" {
		return nil, fmt.Errorf("hubUrl is not configured")
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return nil, fmt.Errorf("invalid hubUrl: %w", err)
	}
	switch strings.ToLower(u.Scheme) {
	case "ws":
		u.Scheme = "http"
	case "wss":
		u.Scheme = "https"
	case "http", "https":
	default:
		return nil, fmt.Errorf("unsupported hubUrl scheme %q", u.Scheme)
	}
	if u.Host == "" {
		return nil, fmt.Errorf("hubUrl missing host")
	}
	u.User = nil
	u.RawQuery = ""
	u.Fragment = ""
	u.Path = strings.TrimSuffix(u.Path, "/ws/node")
	u.Path = strings.TrimRight(u.Path, "/")
	return u, nil
}

// ResolveRepoURL resolves a relative /git/... repoUrl against hubUplinkURL and returns whether
// the resolved target shares the exact same scheme + host + effective port as hubUplinkURL.
// Embedded URL credentials are always stripped so tokens are never persisted into .git/config.
func ResolveRepoURL(repoURL string, hubUplinkURL string) (cleanURL string, sameOrigin bool, err error) {
	trimmed := strings.TrimSpace(repoURL)
	if trimmed == "" {
		return "", false, domain.ValidationError("repoUrl is required", map[string]any{"field": "repoUrl"})
	}
	if domain.IsUNCNetworkPath(trimmed) {
		return "", false, domain.ValidationError("UNC network paths are forbidden", map[string]any{"field": "repoUrl"})
	}

	var hubBase *url.URL
	if strings.TrimSpace(hubUplinkURL) != "" {
		hubBase, _ = NormalizeHubBaseURL(hubUplinkURL)
	}

	if strings.HasPrefix(trimmed, "/") {
		if hubBase == nil {
			return "", false, domain.ValidationError(
				"relative repoUrl requires hubUplink.hubUrl to be configured",
				map[string]any{"field": "repoUrl"},
			)
		}
		joined := *hubBase
		joined.Path = hubBase.Path + trimmed
		joined.User = nil
		return joined.String(), true, nil
	}

	parsed, parseErr := url.Parse(trimmed)
	if parseErr != nil {
		return "", false, domain.ValidationError("invalid repoUrl", map[string]any{"field": "repoUrl", "reason": parseErr.Error()})
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", false, domain.ValidationError("repoUrl must use http://, https://, or relative /git/... path", map[string]any{"field": "repoUrl"})
	}
	if parsed.Host == "" {
		return "", false, domain.ValidationError("repoUrl missing host", map[string]any{"field": "repoUrl"})
	}

	// Always strip inline credentials so they never land in .git/config.
	parsed.User = nil
	cleanURL = parsed.String()

	if hubBase != nil {
		sameOrigin = urlsSameOrigin(parsed, hubBase)
	}
	return cleanURL, sameOrigin, nil
}

func urlsSameOrigin(a, b *url.URL) bool {
	sa := strings.ToLower(a.Scheme)
	sb := strings.ToLower(b.Scheme)
	if sa != sb {
		return false
	}
	ha := strings.ToLower(a.Hostname())
	hb := strings.ToLower(b.Hostname())
	if ha != hb {
		return false
	}
	return effectivePort(sa, a.Port()) == effectivePort(sb, b.Port())
}

func effectivePort(scheme, port string) string {
	if port != "" {
		return port
	}
	if scheme == "https" {
		return "443"
	}
	return "80"
}

// IsBinaryData performs a fast NUL-byte sniff on the first 8 KiB.
func IsBinaryData(data []byte) bool {
	sample := data
	if len(sample) > 8192 {
		sample = sample[:8192]
	}
	return bytes.IndexByte(sample, 0) >= 0
}
