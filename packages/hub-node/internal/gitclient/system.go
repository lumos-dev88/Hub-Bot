package gitclient

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
)

const (
	defaultGitReadTimeout  = 10 * time.Second
	defaultGitWriteTimeout = 55 * time.Second
)

// SystemClient executes Git operations via the host `git` CLI with zero credential persistence.
type SystemClient struct {
	info domain.GitEngineInfo
}

func NewSystemClient(info domain.GitEngineInfo) *SystemClient {
	info.Mode = "system"
	return &SystemClient{info: info}
}

func (c *SystemClient) EngineInfo() domain.GitEngineInfo {
	return c.info
}

func (c *SystemClient) IsGitRepo(dir string) bool {
	return hasDotGit(dir)
}

func (c *SystemClient) runGit(ctx context.Context, dir string, timeout time.Duration, token string, sameOrigin bool, args ...string) ([]byte, error) {
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, timeout)
		defer cancel()
	}

	fullArgs := append([]string{"--no-pager"}, args...)
	cmd := exec.CommandContext(ctx, "git", fullArgs...)
	cmd.Dir = dir

	env := make([]string, 0, len(os.Environ())+6)
	for _, entry := range os.Environ() {
		if strings.HasPrefix(entry, "GIT_CONFIG_COUNT=") ||
			strings.HasPrefix(entry, "GIT_CONFIG_KEY_") ||
			strings.HasPrefix(entry, "GIT_CONFIG_VALUE_") ||
			strings.HasPrefix(entry, "GIT_TERMINAL_PROMPT=") ||
			strings.HasPrefix(entry, "GIT_ASKPASS=") {
			continue
		}
		env = append(env, entry)
	}
	env = append(env,
		"GIT_TERMINAL_PROMPT=0",
		"GIT_ASKPASS=",
		"LC_ALL=C",
	)
	if sameOrigin && strings.TrimSpace(token) != "" {
		// Inject Bearer token strictly via transient environment variables — never in CLI args or .git/config.
		env = append(env,
			"GIT_CONFIG_COUNT=1",
			"GIT_CONFIG_KEY_0=http.extraHeader",
			"GIT_CONFIG_VALUE_0=Authorization: Bearer "+strings.TrimSpace(token),
		)
	}
	cmd.Env = env

	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return stdout.Bytes(), fmt.Errorf("git %s: %s", strings.Join(args, " "), msg)
	}
	return stdout.Bytes(), nil
}

func (c *SystemClient) Status(ctx context.Context, dir string) (StatusSummary, error) {
	if !c.IsGitRepo(dir) {
		return StatusSummary{IsGitRepo: false}, nil
	}

	branchOut, err := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "symbolic-ref", "--short", "HEAD")
	branch := strings.TrimSpace(string(branchOut))
	if err != nil || branch == "" {
		if revOut, revErr := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "rev-parse", "--short", "HEAD"); revErr == nil {
			branch = strings.TrimSpace(string(revOut))
		}
	}

	raw, err := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "status", "--porcelain=v1", "-z", "-uall")
	if err != nil {
		return StatusSummary{}, err
	}

	files := parsePorcelainZ(dir, raw)
	return StatusSummary{
		IsGitRepo:  true,
		Branch:     branch,
		DirtyCount: len(files),
		Files:      files,
	}, nil
}

func parsePorcelainZ(dir string, raw []byte) []domain.ChangedFileEntry {
	tokens := bytes.Split(raw, []byte{0})
	entries := make([]domain.ChangedFileEntry, 0)
	for i := 0; i < len(tokens); i++ {
		tok := tokens[i]
		if len(tok) < 4 {
			continue
		}
		x := tok[0]
		y := tok[1]
		relPath := strings.ReplaceAll(string(tok[3:]), "\\", "/")
		if x == 'R' || x == 'C' || y == 'R' || y == 'C' {
			// In porcelain v1 -z, rename/copy has an extra NUL-separated source path right after destination.
			i++
		}
		if relPath == "" || HasIgnoredDirSegment(relPath) {
			continue
		}

		status := mapPorcelainStatus(x, y)
		entry := domain.ChangedFileEntry{
			Path:   relPath,
			Status: status,
		}
		if status != "deleted" {
			if info, err := os.Stat(filepath.Join(dir, filepath.FromSlash(relPath))); err == nil && !info.IsDir() {
				entry.SizeBytes = info.Size()
			}
		}
		entries = append(entries, entry)
	}
	sort.Slice(entries, func(i, j int) bool {
		return entries[i].Path < entries[j].Path
	})
	return entries
}

func mapPorcelainStatus(x, y byte) string {
	switch {
	case x == '?' && y == '?':
		return "untracked"
	case x == 'R' || y == 'R':
		return "renamed"
	case x == 'D' || y == 'D':
		return "deleted"
	case x == 'A' || y == 'A':
		return "added"
	default:
		return "modified"
	}
}

func (c *SystemClient) FileDiff(ctx context.Context, dir string, relPath string, maxBytes int) (string, bool, bool, error) {
	if !c.IsGitRepo(dir) {
		return "", false, false, domain.ValidationError("directory is not a git repository", nil)
	}
	// Check whether HEAD exists; if unborn, diff cached changes.
	var out []byte
	var err error
	if _, headErr := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "rev-parse", "--verify", "HEAD"); headErr == nil {
		out, err = c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "diff", "--no-ext-diff", "--no-color", "HEAD", "--", relPath)
	} else {
		out, err = c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "diff", "--cached", "--no-ext-diff", "--no-color", "--", relPath)
	}
	if err != nil {
		return "", false, false, err
	}

	if IsBinaryData(out) || bytes.Contains(out, []byte("Binary files ")) && bytes.Contains(out, []byte(" differ")) {
		return "", true, false, nil
	}
	truncated := false
	if maxBytes > 0 && len(out) > maxBytes {
		out = []byte(truncateUTF8(string(out), maxBytes))
		truncated = true
	}
	return string(out), false, truncated, nil
}

func (c *SystemClient) ensureRemote(ctx context.Context, dir, remoteName, cleanURL string) error {
	if _, err := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "remote", "get-url", remoteName); err == nil {
		_, err = c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "remote", "set-url", remoteName, cleanURL)
		return err
	}
	_, err := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "remote", "add", remoteName, cleanURL)
	return err
}

func (c *SystemClient) Sync(ctx context.Context, dir string, req domain.GitSyncRequest, auth AuthContext) (domain.GitSyncResult, error) {
	remoteName, err := ValidateRemoteName(req.RemoteName)
	if err != nil {
		return domain.GitSyncResult{}, err
	}
	cleanURL, sameOrigin, err := ResolveRepoURL(req.RepoURL, auth.HubURL)
	if err != nil {
		return domain.GitSyncResult{}, err
	}

	if !c.IsGitRepo(dir) {
		if _, err := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "init"); err != nil {
			return domain.GitSyncResult{}, domain.InternalError("git init failed", err)
		}
	}

	if err := c.ensureRemote(ctx, dir, remoteName, cleanURL); err != nil {
		return domain.GitSyncResult{}, domain.InternalError("configure git remote failed", err)
	}

	if _, err := c.runGit(ctx, dir, defaultGitWriteTimeout, auth.NodeToken, sameOrigin, "fetch", remoteName); err != nil {
		return domain.GitSyncResult{}, domain.InternalError("git fetch failed", err)
	}

	targetBranch := strings.TrimSpace(req.Branch)
	_, hasHeadErr := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "rev-parse", "--verify", "HEAD")
	headUnborn := hasHeadErr != nil

	if targetBranch != "" {
		remoteRef := "refs/remotes/" + remoteName + "/" + targetBranch
		if _, err := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "rev-parse", "--verify", remoteRef); err == nil {
			if _, localErr := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "rev-parse", "--verify", "refs/heads/"+targetBranch); localErr != nil {
				_, _ = c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "checkout", "-b", targetBranch, remoteRef)
			} else if headUnborn {
				_, _ = c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "checkout", targetBranch)
			}
		}
	} else if headUnborn {
		for _, candidate := range []string{"main", "master"} {
			remoteRef := "refs/remotes/" + remoteName + "/" + candidate
			if _, err := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "rev-parse", "--verify", remoteRef); err == nil {
				_, _ = c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "checkout", "-b", candidate, remoteRef)
				break
			}
		}
	}

	branchOut, _ := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "symbolic-ref", "--short", "HEAD")
	branch := strings.TrimSpace(string(branchOut))
	headOut, headErr := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "rev-parse", "HEAD")
	headCommit := ""
	if headErr == nil {
		headCommit = strings.TrimSpace(string(headOut))
	}

	return domain.GitSyncResult{
		Engine:     "system",
		RemoteName: remoteName,
		Branch:     branch,
		HeadCommit: headCommit,
		Synced:     true,
	}, nil
}

func (c *SystemClient) PushBranch(ctx context.Context, dir string, botID string, req domain.GitPushBranchRequest, auth AuthContext) (domain.GitPushBranchResult, error) {
	remoteName, err := ValidateRemoteName(req.RemoteName)
	if err != nil {
		return domain.GitPushBranchResult{}, err
	}
	branch := strings.TrimSpace(req.Branch)
	if branch == "" {
		branch = "bot/" + botID
	}
	if err := ValidateBotBranch(branch); err != nil {
		return domain.GitPushBranchResult{}, err
	}
	cleanURL, sameOrigin, err := ResolveRepoURL(req.RepoURL, auth.HubURL)
	if err != nil {
		return domain.GitPushBranchResult{}, err
	}

	if !c.IsGitRepo(dir) {
		if _, err := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "init"); err != nil {
			return domain.GitPushBranchResult{}, domain.InternalError("git init failed", err)
		}
	}
	if err := c.ensureRemote(ctx, dir, remoteName, cleanURL); err != nil {
		return domain.GitPushBranchResult{}, domain.InternalError("configure git remote failed", err)
	}

	// Switch to or create the bot/* branch without clobbering uncommitted files.
	_, hasHeadErr := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "rev-parse", "--verify", "HEAD")
	if hasHeadErr != nil {
		if _, err := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "symbolic-ref", "HEAD", "refs/heads/"+branch); err != nil {
			return domainGitErr("switch unborn branch failed", err)
		}
	} else {
		curOut, _ := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "symbolic-ref", "--short", "HEAD")
		if strings.TrimSpace(string(curOut)) != branch {
			if _, existsErr := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "rev-parse", "--verify", "refs/heads/"+branch); existsErr == nil {
				if _, err := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "checkout", branch); err != nil {
					return domain.GitPushBranchResult{}, domain.InternalError("git checkout failed", err)
				}
			} else {
				if _, err := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "checkout", "-b", branch); err != nil {
					return domain.GitPushBranchResult{}, domain.InternalError("git checkout -b failed", err)
				}
			}
		}
	}

	// Inspect all working-tree changes, skipping sensitive files and >5MB files.
	rawStatus, err := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "status", "--porcelain=v1", "-z", "-uall")
	if err != nil {
		return domain.GitPushBranchResult{}, domain.InternalError("git status failed", err)
	}
	changed := parsePorcelainZ(dir, rawStatus)
	var (
		skippedFiles []string
		stagedCount  int
	)
	for _, f := range changed {
		if IsSensitivePath(f.Path) {
			skippedFiles = append(skippedFiles, f.Path)
			if _, rErr := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "reset", "-q", "--", f.Path); rErr != nil {
				_, _ = c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "rm", "--cached", "--ignore-unmatch", "--", f.Path)
			}
			continue
		}
		if f.Status != "deleted" && f.SizeBytes > MaxCommitFileBytes {
			skippedFiles = append(skippedFiles, f.Path)
			if _, rErr := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "reset", "-q", "--", f.Path); rErr != nil {
				_, _ = c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "rm", "--cached", "--ignore-unmatch", "--", f.Path)
			}
			continue
		}
		if f.Status == "deleted" {
			if _, err := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "add", "-u", "--", f.Path); err != nil {
				_, _ = c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "rm", "--cached", "--ignore-unmatch", "--", f.Path)
			}
		} else {
			if _, err := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "add", "--", f.Path); err != nil {
				return domain.GitPushBranchResult{}, domain.InternalError("git add failed", err)
			}
		}
		stagedCount++
	}

	stagedNamesRaw, _ := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "diff", "--cached", "--name-only")
	stagedLines := splitLinesKeep(string(stagedNamesRaw))
	filesCommitted := 0
	if len(stagedLines) > 0 {
		commitMsg := strings.TrimSpace(req.CommitMessage)
		if commitMsg == "" {
			commitMsg = fmt.Sprintf("hub-node: sync changes from %s", botID)
		}
		if _, err := c.runGit(ctx, dir, defaultGitReadTimeout, "", false,
			"-c", "user.name=Hub-Node Bot",
			"-c", "user.email=hub-node@local",
			"commit", "-m", commitMsg,
		); err != nil {
			return domain.GitPushBranchResult{}, domain.InternalError("git commit failed", err)
		}
		filesCommitted = len(stagedLines)
	} else if stagedCount == 0 {
		if _, headErr := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "rev-parse", "--verify", "HEAD"); headErr != nil {
			return domain.GitPushBranchResult{}, domain.ValidationError("no committable changes to push", map[string]any{"skippedFiles": skippedFiles})
		}
	}

	headOut, err := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "rev-parse", "HEAD")
	if err != nil {
		return domain.GitPushBranchResult{}, domain.InternalError("resolve HEAD commit failed", err)
	}
	commitHash := strings.TrimSpace(string(headOut))

	if _, err := c.runGit(ctx, dir, defaultGitWriteTimeout, auth.NodeToken, sameOrigin,
		"push", remoteName, "HEAD:refs/heads/"+branch,
	); err != nil {
		return domain.GitPushBranchResult{}, domain.InternalError("git push failed", err)
	}

	return domain.GitPushBranchResult{
		BotID:          botID,
		Engine:         "system",
		RemoteName:     remoteName,
		Branch:         branch,
		CommitHash:     commitHash,
		Pushed:         true,
		FilesCommitted: filesCommitted,
		SkippedFiles:   skippedFiles,
	}, nil
}

func domainGitErr(msg string, err error) (domain.GitPushBranchResult, error) {
	if errors.Is(err, context.DeadlineExceeded) {
		return domain.GitPushBranchResult{}, domain.InternalError(msg+" (timeout)", err)
	}
	return domain.GitPushBranchResult{}, domain.InternalError(msg, err)
}
