package gitclient

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/go-git/go-git/v5"
	"github.com/go-git/go-git/v5/config"
	"github.com/go-git/go-git/v5/plumbing"
	"github.com/go-git/go-git/v5/plumbing/object"
	"github.com/go-git/go-git/v5/plumbing/transport"
	githttp "github.com/go-git/go-git/v5/plumbing/transport/http"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
)

// BuiltinClient implements Client purely in Go via github.com/go-git/go-git/v5 (CGO_ENABLED=0).
type BuiltinClient struct {
	info domain.GitEngineInfo
}

func NewBuiltinClient(info domain.GitEngineInfo) *BuiltinClient {
	info.Mode = "builtin"
	if info.Version == "" {
		info.Version = "go-git/v5"
	}
	return &BuiltinClient{info: info}
}

func (c *BuiltinClient) EngineInfo() domain.GitEngineInfo {
	return c.info
}

func (c *BuiltinClient) IsGitRepo(dir string) bool {
	return hasDotGit(dir)
}

func builtinAuth(token string, sameOrigin bool) transport.AuthMethod {
	if !sameOrigin || strings.TrimSpace(token) == "" {
		return nil
	}
	return &githttp.BasicAuth{
		Username: "hub-node",
		Password: strings.TrimSpace(token),
	}
}

func ensureBuiltinRemote(repo *git.Repository, remoteName, cleanURL string) error {
	cfg, err := repo.Config()
	if err != nil {
		return err
	}
	if cfg.Remotes == nil {
		cfg.Remotes = make(map[string]*config.RemoteConfig)
	}
	// Only create or update the target remoteName; never touch user's "origin".
	cfg.Remotes[remoteName] = &config.RemoteConfig{
		Name: remoteName,
		URLs: []string{cleanURL},
		Fetch: []config.RefSpec{
			config.RefSpec(fmt.Sprintf("+refs/heads/*:refs/remotes/%s/*", remoteName)),
		},
	}
	return repo.SetConfig(cfg)
}

func readCurrentBranch(repo *git.Repository) string {
	ref, err := repo.Reference(plumbing.HEAD, false)
	if err != nil {
		return ""
	}
	if ref.Type() == plumbing.SymbolicReference {
		return ref.Target().Short()
	}
	if len(ref.Hash().String()) >= 7 {
		return ref.Hash().String()[:7]
	}
	return ref.Hash().String()
}

func (c *BuiltinClient) Status(_ context.Context, dir string) (StatusSummary, error) {
	if !c.IsGitRepo(dir) {
		return StatusSummary{IsGitRepo: false}, nil
	}
	repo, err := git.PlainOpen(dir)
	if err != nil {
		return StatusSummary{}, err
	}
	wt, err := repo.Worktree()
	if err != nil {
		return StatusSummary{}, err
	}
	st, err := wt.Status()
	if err != nil {
		return StatusSummary{}, err
	}

	files := make([]domain.ChangedFileEntry, 0, len(st))
	for relPath, fs := range st {
		norm := strings.ReplaceAll(relPath, "\\", "/")
		if norm == "" || HasIgnoredDirSegment(norm) {
			continue
		}
		if fs.Worktree == git.Unmodified && fs.Staging == git.Unmodified {
			continue
		}
		status := mapGoGitStatus(fs)
		entry := domain.ChangedFileEntry{
			Path:   norm,
			Status: status,
		}
		if status != "deleted" {
			if info, statErr := os.Stat(filepath.Join(dir, filepath.FromSlash(norm))); statErr == nil && !info.IsDir() {
				entry.SizeBytes = info.Size()
			}
		}
		files = append(files, entry)
	}
	sort.Slice(files, func(i, j int) bool {
		return files[i].Path < files[j].Path
	})

	return StatusSummary{
		IsGitRepo:  true,
		Branch:     readCurrentBranch(repo),
		DirtyCount: len(files),
		Files:      files,
	}, nil
}

func mapGoGitStatus(fs *git.FileStatus) string {
	switch {
	case fs.Worktree == git.Untracked && fs.Staging == git.Untracked:
		return "untracked"
	case fs.Staging == git.Renamed || fs.Worktree == git.Renamed:
		return "renamed"
	case fs.Staging == git.Deleted || fs.Worktree == git.Deleted:
		return "deleted"
	case fs.Staging == git.Added || fs.Worktree == git.Added:
		return "added"
	default:
		return "modified"
	}
}

func (c *BuiltinClient) FileDiff(_ context.Context, dir string, relPath string, maxBytes int) (string, bool, bool, error) {
	if !c.IsGitRepo(dir) {
		return "", false, false, domain.ValidationError("directory is not a git repository", nil)
	}
	repo, err := git.PlainOpen(dir)
	if err != nil {
		return "", false, false, err
	}

	var oldBytes []byte
	if headRef, headErr := repo.Head(); headErr == nil {
		if commit, cErr := repo.CommitObject(headRef.Hash()); cErr == nil {
			if tree, tErr := commit.Tree(); tErr == nil {
				if fileObj, fErr := tree.File(relPath); fErr == nil {
					if r, rErr := fileObj.Reader(); rErr == nil {
						oldBytes, _ = io.ReadAll(io.LimitReader(r, int64(maxBytes)+64*1024))
						_ = r.Close()
					}
				}
			}
		}
	}

	// Read working tree file safely via Go 1.24 os.OpenRoot.
	var newBytes []byte
	root, rootErr := os.OpenRoot(dir)
	if rootErr != nil {
		return "", false, false, rootErr
	}
	defer root.Close()
	if f, fErr := root.Open(relPath); fErr == nil {
		newBytes, _ = io.ReadAll(io.LimitReader(f, int64(maxBytes)+64*1024))
		_ = f.Close()
	}

	if IsBinaryData(oldBytes) || IsBinaryData(newBytes) {
		return "", true, false, nil
	}
	diff, truncated := BuildUnifiedDiff(relPath, string(oldBytes), string(newBytes), maxBytes)
	return diff, false, truncated, nil
}

func (c *BuiltinClient) Sync(ctx context.Context, dir string, req domain.GitSyncRequest, auth AuthContext) (domain.GitSyncResult, error) {
	remoteName, err := ValidateRemoteName(req.RemoteName)
	if err != nil {
		return domain.GitSyncResult{}, err
	}
	cleanURL, sameOrigin, err := ResolveRepoURL(req.RepoURL, auth.HubURL)
	if err != nil {
		return domain.GitSyncResult{}, err
	}

	var repo *git.Repository
	if c.IsGitRepo(dir) {
		repo, err = git.PlainOpen(dir)
	} else {
		repo, err = git.PlainInit(dir, false)
	}
	if err != nil {
		return domain.GitSyncResult{}, domain.InternalError("open/init builtin git repo failed", err)
	}

	if err := ensureBuiltinRemote(repo, remoteName, cleanURL); err != nil {
		return domain.GitSyncResult{}, domain.InternalError("configure builtin git remote failed", err)
	}

	fetchCtx, cancel := context.WithTimeout(ctx, defaultGitWriteTimeout)
	defer cancel()

	fetchErr := repo.FetchContext(fetchCtx, &git.FetchOptions{
		RemoteName: remoteName,
		Auth:       builtinAuth(auth.NodeToken, sameOrigin),
		Force:      false,
	})
	if fetchErr != nil && !errors.Is(fetchErr, git.NoErrAlreadyUpToDate) && !errors.Is(fetchErr, transport.ErrEmptyRemoteRepository) {
		return domain.GitSyncResult{}, domain.InternalError("builtin git fetch failed", fetchErr)
	}

	_, headErr := repo.Head()
	headUnborn := headErr != nil
	targetBranch := strings.TrimSpace(req.Branch)

	checkoutFromRemote := func(branchName string) bool {
		remRefName := plumbing.NewRemoteReferenceName(remoteName, branchName)
		remRef, rErr := repo.Reference(remRefName, true)
		if rErr != nil {
			return false
		}
		localRefName := plumbing.NewBranchReferenceName(branchName)
		if _, lErr := repo.Reference(localRefName, true); lErr != nil {
			_ = repo.Storer.SetReference(plumbing.NewHashReference(localRefName, remRef.Hash()))
		}
		wt, wErr := repo.Worktree()
		if wErr != nil {
			return false
		}
		if err := wt.Checkout(&git.CheckoutOptions{
			Branch: localRefName,
			Keep:   !headUnborn,
		}); err == nil {
			return true
		}
		return false
	}

	if targetBranch != "" {
		checkoutFromRemote(targetBranch)
	} else if headUnborn {
		for _, candidate := range []string{"main", "master"} {
			if checkoutFromRemote(candidate) {
				break
			}
		}
	}

	headCommit := ""
	if h, hErr := repo.Head(); hErr == nil {
		headCommit = h.Hash().String()
	}

	return domain.GitSyncResult{
		Engine:     "builtin",
		RemoteName: remoteName,
		Branch:     readCurrentBranch(repo),
		HeadCommit: headCommit,
		Synced:     true,
	}, nil
}

func (c *BuiltinClient) PushBranch(ctx context.Context, dir string, botID string, req domain.GitPushBranchRequest, auth AuthContext) (domain.GitPushBranchResult, error) {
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

	var repo *git.Repository
	if c.IsGitRepo(dir) {
		repo, err = git.PlainOpen(dir)
	} else {
		repo, err = git.PlainInit(dir, false)
	}
	if err != nil {
		return domain.GitPushBranchResult{}, domain.InternalError("open/init builtin git repo failed", err)
	}
	if err := ensureBuiltinRemote(repo, remoteName, cleanURL); err != nil {
		return domain.GitPushBranchResult{}, domain.InternalError("configure builtin git remote failed", err)
	}

	wt, err := repo.Worktree()
	if err != nil {
		return domain.GitPushBranchResult{}, domain.InternalError("open builtin worktree failed", err)
	}

	branchRef := plumbing.NewBranchReferenceName(branch)
	headRef, headErr := repo.Head()
	if headErr != nil {
		// Unborn repo: point symbolic HEAD directly to refs/heads/bot/...
		if err := repo.Storer.SetReference(plumbing.NewSymbolicReference(plumbing.HEAD, branchRef)); err != nil {
			return domain.GitPushBranchResult{}, domain.InternalError("set unborn branch HEAD failed", err)
		}
	} else if headRef.Name() != branchRef {
		if _, bErr := repo.Reference(branchRef, true); bErr != nil {
			// Create branch at current HEAD without clobbering uncommitted working-tree files.
			if err := repo.Storer.SetReference(plumbing.NewHashReference(branchRef, headRef.Hash())); err != nil {
				return domain.GitPushBranchResult{}, domain.InternalError("create bot branch failed", err)
			}
			if err := repo.Storer.SetReference(plumbing.NewSymbolicReference(plumbing.HEAD, branchRef)); err != nil {
				return domain.GitPushBranchResult{}, domain.InternalError("switch HEAD to bot branch failed", err)
			}
		} else {
			if err := wt.Checkout(&git.CheckoutOptions{Branch: branchRef, Keep: true}); err != nil {
				return domain.GitPushBranchResult{}, domain.InternalError("checkout bot branch failed", err)
			}
		}
	}

	st, err := wt.Status()
	if err != nil {
		return domain.GitPushBranchResult{}, domain.InternalError("builtin git status failed", err)
	}

	paths := make([]string, 0, len(st))
	for p := range st {
		paths = append(paths, p)
	}
	sort.Strings(paths)

	var (
		skippedFiles   []string
		filesCommitted int
	)
	for _, rawPath := range paths {
		fs := st[rawPath]
		if fs.Worktree == git.Unmodified && fs.Staging == git.Unmodified {
			continue
		}
		norm := strings.ReplaceAll(rawPath, "\\", "/")
		if HasIgnoredDirSegment(norm) {
			continue
		}
		if IsSensitivePath(norm) {
			skippedFiles = append(skippedFiles, norm)
			continue
		}
		status := mapGoGitStatus(fs)
		if status != "deleted" {
			info, statErr := os.Stat(filepath.Join(dir, filepath.FromSlash(norm)))
			if statErr == nil && !info.IsDir() && info.Size() > MaxCommitFileBytes {
				skippedFiles = append(skippedFiles, norm)
				continue
			}
			if _, addErr := wt.Add(rawPath); addErr != nil {
				return domain.GitPushBranchResult{}, domain.InternalError("builtin git add failed", addErr)
			}
			filesCommitted++
		} else {
			if _, rmErr := wt.Remove(rawPath); rmErr != nil {
				return domain.GitPushBranchResult{}, domain.InternalError("builtin git remove failed", rmErr)
			}
			filesCommitted++
		}
	}

	var commitHash string
	if filesCommitted > 0 {
		commitMsg := strings.TrimSpace(req.CommitMessage)
		if commitMsg == "" {
			commitMsg = fmt.Sprintf("hub-node: sync changes from %s", botID)
		}
		sig := &object.Signature{
			Name:  "Hub-Node Bot",
			Email: "hub-node@local",
			When:  time.Now().UTC(),
		}
		h, cErr := wt.Commit(commitMsg, &git.CommitOptions{
			Author:    sig,
			Committer: sig,
		})
		if cErr != nil {
			return domain.GitPushBranchResult{}, domain.InternalError("builtin git commit failed", cErr)
		}
		commitHash = h.String()
	} else {
		h, hErr := repo.Head()
		if hErr != nil {
			return domain.GitPushBranchResult{}, domain.ValidationError("no committable changes to push", map[string]any{"skippedFiles": skippedFiles})
		}
		commitHash = h.Hash().String()
	}

	pushCtx, cancel := context.WithTimeout(ctx, defaultGitWriteTimeout)
	defer cancel()

	refSpec := config.RefSpec(fmt.Sprintf("refs/heads/%s:refs/heads/%s", branch, branch))
	pushErr := repo.PushContext(pushCtx, &git.PushOptions{
		RemoteName: remoteName,
		RefSpecs:   []config.RefSpec{refSpec},
		Auth:       builtinAuth(auth.NodeToken, sameOrigin),
	})
	if pushErr != nil && !errors.Is(pushErr, git.NoErrAlreadyUpToDate) {
		return domain.GitPushBranchResult{}, domain.InternalError("builtin git push failed", pushErr)
	}

	return domain.GitPushBranchResult{
		BotID:          botID,
		Engine:         "builtin",
		RemoteName:     remoteName,
		Branch:         branch,
		CommitHash:     commitHash,
		Pushed:         true,
		FilesCommitted: filesCommitted,
		SkippedFiles:   skippedFiles,
	}, nil
}
