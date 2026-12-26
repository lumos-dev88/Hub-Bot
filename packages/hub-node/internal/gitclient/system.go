package gitclient

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"sort"
	"strconv"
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
	if domain.IsUNCNetworkPath(dir) {
		return StatusSummary{}, domain.ValidationError("UNC network paths are forbidden", map[string]any{"field": "workingDir"})
	}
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
	ahead, behind, tracking := c.computeLocalAheadBehind(ctx, dir, branch, "")
	return StatusSummary{
		IsGitRepo:      true,
		Branch:         branch,
		DirtyCount:     len(files),
		BehindCount:    behind,
		AheadCount:     ahead,
		TrackingRemote: tracking,
		Files:          files,
	}, nil
}

// ensureRepoLocalConfig idempotently applies cross-platform repo-local git settings
// without ever modifying global ~/.gitconfig.
func (c *SystemClient) ensureRepoLocalConfig(ctx context.Context, dir string) {
	_, _ = c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "config", "--local", "core.autocrlf", "false")
	if goruntime.GOOS == "windows" {
		_, _ = c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "config", "--local", "core.longpaths", "true")
	}
}

// computeLocalAheadBehind calculates ahead/behind commit counts strictly from local refs (zero network).
func (c *SystemClient) computeLocalAheadBehind(ctx context.Context, dir, branch, preferredRef string) (ahead int, behind int, tracking string) {
	if _, headErr := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "rev-parse", "--verify", "--quiet", "HEAD"); headErr != nil {
		return 0, 0, ""
	}

	var targetRef string
	if preferredRef != "" {
		if _, err := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "rev-parse", "--verify", "--quiet", preferredRef); err == nil {
			targetRef = preferredRef
			tracking = strings.TrimPrefix(preferredRef, "refs/remotes/")
		}
	}

	if targetRef == "" && branch != "" {
		// 1. Prefer hub-internal/<branch>
		cand := "refs/remotes/" + DefaultRemoteName + "/" + branch
		if _, err := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "rev-parse", "--verify", "--quiet", cand); err == nil {
			targetRef = cand
			tracking = DefaultRemoteName + "/" + branch
		}
	}
	if targetRef == "" {
		// 2. Fallback to configured upstream @{u}
		if out, err := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"); err == nil {
			up := strings.TrimSpace(string(out))
			if up != "" {
				targetRef = "@{u}"
				tracking = up
			}
		}
	}
	if targetRef == "" && branch != "" {
		// 3. Fallback to origin/<branch>
		cand := "refs/remotes/origin/" + branch
		if _, err := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "rev-parse", "--verify", "--quiet", cand); err == nil {
			targetRef = cand
			tracking = "origin/" + branch
		}
	}
	if targetRef == "" {
		return 0, 0, ""
	}

	out, err := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "rev-list", "--left-right", "--count", "HEAD..."+targetRef)
	if err != nil {
		return 0, 0, tracking
	}
	parts := strings.Fields(strings.TrimSpace(string(out)))
	if len(parts) == 2 {
		ahead, _ = strconv.Atoi(parts[0])
		behind, _ = strconv.Atoi(parts[1])
	}
	return ahead, behind, tracking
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
	if domain.IsUNCNetworkPath(dir) || domain.IsUNCNetworkPath(relPath) {
		return "", false, false, domain.ValidationError("UNC network paths are forbidden", nil)
	}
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
	if domain.IsUNCNetworkPath(dir) {
		return domain.GitSyncResult{}, domain.ValidationError("UNC network paths are forbidden", map[string]any{"field": "workingDir"})
	}
	remoteName, err := ValidateRemoteName(req.RemoteName)
	if err != nil {
		return domain.GitSyncResult{}, err
	}
	checkoutBranch := strings.TrimSpace(req.CheckoutBranch)
	if checkoutBranch != "" {
		if err := ValidateBotBranch(checkoutBranch); err != nil {
			return domain.GitSyncResult{}, err
		}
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
	c.ensureRepoLocalConfig(ctx, dir)

	if err := c.ensureRemote(ctx, dir, remoteName, cleanURL); err != nil {
		return domain.GitSyncResult{}, domain.InternalError("configure git remote failed", err)
	}

	if _, err := c.runGit(ctx, dir, defaultGitWriteTimeout, auth.NodeToken, sameOrigin, "fetch", remoteName); err != nil {
		return domain.GitSyncResult{}, domain.InternalError("git fetch failed", err)
	}

	ffOnly := req.FFOnly == nil || *req.FFOnly

	_, hasHeadErr := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "rev-parse", "--verify", "HEAD")
	headUnborn := hasHeadErr != nil

	curBranchOut, _ := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "symbolic-ref", "--short", "HEAD")
	curBranch := strings.TrimSpace(string(curBranchOut))

	targetBranch := strings.TrimSpace(req.Branch)
	if targetBranch == "" {
		if curBranch != "" {
			if _, err := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "rev-parse", "--verify", "--quiet", "refs/remotes/"+remoteName+"/"+curBranch); err == nil {
				targetBranch = curBranch
			}
		}
		if targetBranch == "" {
			for _, candidate := range []string{"main", "master"} {
				if _, err := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "rev-parse", "--verify", "--quiet", "refs/remotes/"+remoteName+"/"+candidate); err == nil {
					targetBranch = candidate
					break
				}
			}
		}
	}

	remoteRef := ""
	if targetBranch != "" {
		cand := "refs/remotes/" + remoteName + "/" + targetBranch
		if _, err := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "rev-parse", "--verify", "--quiet", cand); err == nil {
			remoteRef = cand
		}
	}

	rawStatus, _ := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "status", "--porcelain=v1", "-z", "-uall")
	dirtyCount := len(parsePorcelainZ(dir, rawStatus))

	var (
		fastForwarded  bool
		dirtySkippedFF bool
	)

	if headUnborn {
		if checkoutBranch != "" && remoteRef != "" {
			if _, err := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "checkout", "-b", checkoutBranch, remoteRef); err != nil {
				return domain.GitSyncResult{}, domain.InternalError("git checkout task branch failed", err)
			}
		} else if remoteRef != "" && targetBranch != "" {
			if _, localErr := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "rev-parse", "--verify", "--quiet", "refs/heads/"+targetBranch); localErr != nil {
				_, _ = c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "checkout", "-b", targetBranch, remoteRef)
			} else {
				_, _ = c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "checkout", targetBranch)
			}
		}
	} else {
		// If currently on targetBranch and ffOnly is enabled, safely fast-forward only when worktree is clean.
		if ffOnly && remoteRef != "" && curBranch != "" && curBranch == targetBranch {
			oldHeadOut, _ := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "rev-parse", "HEAD")
			remHeadOut, _ := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "rev-parse", remoteRef)
			oldHead := strings.TrimSpace(string(oldHeadOut))
			remHead := strings.TrimSpace(string(remHeadOut))
			if oldHead != "" && remHead != "" && oldHead != remHead {
				if dirtyCount > 0 {
					dirtySkippedFF = true
				} else {
					if _, ffErr := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "merge", "--ff-only", remoteRef); ffErr == nil {
						newHeadOut, _ := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "rev-parse", "HEAD")
						if strings.TrimSpace(string(newHeadOut)) != oldHead {
							fastForwarded = true
						}
					}
				}
			}
		}

		// If caller asked to checkout/create a bot/* task branch, do so without clobbering uncommitted edits.
		if checkoutBranch != "" && curBranch != checkoutBranch {
			if _, existsErr := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "rev-parse", "--verify", "--quiet", "refs/heads/"+checkoutBranch); existsErr == nil {
				if _, err := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "checkout", checkoutBranch); err != nil {
					return domain.GitSyncResult{}, domain.InternalError("git checkout task branch failed", err)
				}
			} else {
				startPoint := "HEAD"
				if remoteRef != "" && dirtyCount == 0 {
					startPoint = remoteRef
				}
				if _, err := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "checkout", "-b", checkoutBranch, startPoint); err != nil {
					return domain.GitSyncResult{}, domain.InternalError("git create task branch failed", err)
				}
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

	preferredRef := remoteRef
	if branch != "" {
		branchRemoteRef := "refs/remotes/" + remoteName + "/" + branch
		if _, err := c.runGit(ctx, dir, defaultGitReadTimeout, "", false, "rev-parse", "--verify", "--quiet", branchRemoteRef); err == nil {
			preferredRef = branchRemoteRef
		}
	}
	ahead, behind, _ := c.computeLocalAheadBehind(ctx, dir, branch, preferredRef)

	res := domain.GitSyncResult{
		Engine:         "system",
		RemoteName:     remoteName,
		Branch:         branch,
		HeadCommit:     headCommit,
		Synced:         true,
		FastForwarded:  fastForwarded,
		DirtySkippedFF: dirtySkippedFF,
		BehindCount:    behind,
		AheadCount:     ahead,
	}
	if dirtySkippedFF {
		res.SuggestedBranch = "bot/wip"
		res.DirtyHint = "工作区有未提交改动，已自动跳过 fast-forward 保护本地文件；建议切换或创建 bot/* 分支继续开发"
	}
	return res, nil
}

func (c *SystemClient) PushBranch(ctx context.Context, dir string, botID string, req domain.GitPushBranchRequest, auth AuthContext) (domain.GitPushBranchResult, error) {
	if domain.IsUNCNetworkPath(dir) {
		return domain.GitPushBranchResult{}, domain.ValidationError("UNC network paths are forbidden", map[string]any{"field": "workingDir"})
	}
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
	c.ensureRepoLocalConfig(ctx, dir)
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
