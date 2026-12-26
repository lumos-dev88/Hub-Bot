package gitclient

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
)

// AuthContext carries the current hubUplink credentials for same-origin token injection.
type AuthContext struct {
	HubURL    string
	NodeToken string
}

// StatusSummary describes a Git repository's branch, ahead/behind counts, and dirty working-tree files.
type StatusSummary struct {
	IsGitRepo      bool
	Branch         string
	DirtyCount     int
	BehindCount    int
	AheadCount     int
	TrackingRemote string
	Files          []domain.ChangedFileEntry
}

// Client abstracts Git operations across the system `git` CLI and embedded pure-Go `go-git/v5`.
type Client interface {
	EngineInfo() domain.GitEngineInfo
	IsGitRepo(dir string) bool
	Status(ctx context.Context, dir string) (StatusSummary, error)
	FileDiff(ctx context.Context, dir string, relPath string, maxBytes int) (diff string, binary bool, truncated bool, err error)
	Sync(ctx context.Context, dir string, req domain.GitSyncRequest, auth AuthContext) (domain.GitSyncResult, error)
	PushBranch(ctx context.Context, dir string, botID string, req domain.GitPushBranchRequest, auth AuthContext) (domain.GitPushBranchResult, error)
}

// DetectEngine inspects HUB_NODE_GIT_ENGINE (auto|system|builtin) and host `git` availability.
func DetectEngine() domain.GitEngineInfo {
	return detectEngineWithOverride("")
}

func detectEngineWithOverride(override string) domain.GitEngineInfo {
	pref := strings.ToLower(strings.TrimSpace(override))
	if pref == "" {
		pref = strings.ToLower(strings.TrimSpace(os.Getenv("HUB_NODE_GIT_ENGINE")))
	}
	if pref == "" {
		pref = "auto"
	}

	sysAvail, sysVer := probeSystemGit()
	switch pref {
	case "builtin":
		return domain.GitEngineInfo{
			Mode:            "builtin",
			SystemAvailable: sysAvail,
			Version:         "go-git/v5",
		}
	case "system":
		return domain.GitEngineInfo{
			Mode:            "system",
			SystemAvailable: sysAvail,
			Version:         sysVer,
		}
	default: // "auto"
		if sysAvail {
			return domain.GitEngineInfo{
				Mode:            "system",
				SystemAvailable: true,
				Version:         sysVer,
			}
		}
		return domain.GitEngineInfo{
			Mode:            "builtin",
			SystemAvailable: false,
			Version:         "go-git/v5",
		}
	}
}

func probeSystemGit() (bool, string) {
	gitPath, err := exec.LookPath("git")
	if err != nil || gitPath == "" {
		return false, ""
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, gitPath, "--version").Output()
	if err != nil {
		return false, ""
	}
	ver := strings.TrimSpace(string(out))
	ver = strings.TrimPrefix(ver, "git version ")
	return true, ver
}

// NewClient constructs a Git Client honoring modeOverride (or HUB_NODE_GIT_ENGINE).
// In auto mode, prefers host `git` when available and falls back seamlessly to pure-Go go-git/v5.
func NewClient(modeOverride string) Client {
	info := detectEngineWithOverride(modeOverride)
	if info.Mode == "system" && info.SystemAvailable {
		return NewSystemClient(info)
	}
	if strings.EqualFold(strings.TrimSpace(modeOverride), "system") {
		return NewSystemClient(info)
	}
	info.Mode = "builtin"
	if info.Version == "" || !info.SystemAvailable {
		info.Version = "go-git/v5"
	}
	return NewBuiltinClient(info)
}

func hasDotGit(dir string) bool {
	if strings.TrimSpace(dir) == "" {
		return false
	}
	_, err := os.Stat(filepath.Join(dir, ".git"))
	return err == nil
}
