package gitclient

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	goruntime "runtime"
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
	// Idempotently write repo-local core.autocrlf=false (and core.longpaths=true on Windows).
	coreSec := cfg.Raw.Section("core")
	coreSec.SetOption("autocrlf", "false")
	if goruntime.GOOS == "windows" {
		coreSec.SetOption("longpaths", "true")
	}
	return repo.SetConfig(cfg)
}

const maxAncestorWalkCommits = 2000

func collectAncestors(repo *git.Repository, start plumbing.Hash) map[plumbing.Hash]struct{} {
	visited := make(map[plumbing.Hash]struct{})
	if start.IsZero() {
		return visited
	}
	queue := []plumbing.Hash{start}
	visited[start] = struct{}{}
	for len(queue) > 0 && len(visited) < maxAncestorWalkCommits {
		cur := queue[0]
		queue = queue[1:]
		commit, err := repo.CommitObject(cur)
		if err != nil {
			continue
		}
		for _, p := range commit.ParentHashes {
			if _, ok := visited[p]; !ok {
				visited[p] = struct{}{}
				queue = append(queue, p)
			}
		}
	}
	return visited
}

func computeBuiltinAheadBehind(repo *git.Repository, headHash, targetHash plumbing.Hash) (ahead int, behind int, headIsAncestor bool) {
	if headHash.IsZero() || targetHash.IsZero() {
		return 0, 0, false
	}
	if headHash == targetHash {
		return 0, 0, true
	}
	headSet := collectAncestors(repo, headHash)
	targetSet := collectAncestors(repo, targetHash)
	_, headIsAncestor = targetSet[headHash]
	for h := range headSet {
		if _, ok := targetSet[h]; !ok {
			ahead++
		}
	}
	for h := range targetSet {
		if _, ok := headSet[h]; !ok {
			behind++
		}
	}
	return ahead, behind, headIsAncestor
}

func resolveBuiltinTrackingRef(repo *git.Repository, branch string, preferredRemote string) (plumbing.Hash, string) {
	if preferredRemote != "" && branch != "" {
		if ref, err := repo.Reference(plumbing.NewRemoteReferenceName(preferredRemote, branch), true); err == nil {
			return ref.Hash(), preferredRemote + "/" + branch
		}
	}
	if branch != "" {
		if ref, err := repo.Reference(plumbing.NewRemoteReferenceName(DefaultRemoteName, branch), true); err == nil {
			return ref.Hash(), DefaultRemoteName + "/" + branch
		}
		if cfg, err := repo.Config(); err == nil {
			if brCfg, ok := cfg.Branches[branch]; ok && brCfg.Remote != "" && brCfg.Merge != "" {
				mergeShort := brCfg.Merge.Short()
				if ref, rErr := repo.Reference(plumbing.NewRemoteReferenceName(brCfg.Remote, mergeShort), true); rErr == nil {
					return ref.Hash(), brCfg.Remote + "/" + mergeShort
				}
			}
		}
		if ref, err := repo.Reference(plumbing.NewRemoteReferenceName("origin", branch), true); err == nil {
			return ref.Hash(), "origin/" + branch
		}
	}
	return plumbing.ZeroHash, ""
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
	if domain.IsUNCNetworkPath(dir) {
		return StatusSummary{}, domain.ValidationError("UNC network paths are forbidden", map[string]any{"field": "workingDir"})
	}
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

	branch := readCurrentBranch(repo)
	var ahead, behind int
	var tracking string
	if headRef, hErr := repo.Head(); hErr == nil {
		var targetHash plumbing.Hash
		targetHash, tracking = resolveBuiltinTrackingRef(repo, branch, "")
		if !targetHash.IsZero() {
			ahead, behind, _ = computeBuiltinAheadBehind(repo, headRef.Hash(), targetHash)
		}
	}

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
	if domain.IsUNCNetworkPath(dir) || domain.IsUNCNetworkPath(relPath) {
		return "", false, false, domain.ValidationError("UNC network paths are forbidden", nil)
	}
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

	ffOnly := req.FFOnly == nil || *req.FFOnly

	headRef, headErr := repo.Head()
	headUnborn := headErr != nil
	curBranch := readCurrentBranch(repo)

	targetBranch := strings.TrimSpace(req.Branch)
	if targetBranch == "" {
		if curBranch != "" {
			if _, rErr := repo.Reference(plumbing.NewRemoteReferenceName(remoteName, curBranch), true); rErr == nil {
				targetBranch = curBranch
			}
		}
		if targetBranch == "" {
			for _, candidate := range []string{"main", "master"} {
				if _, rErr := repo.Reference(plumbing.NewRemoteReferenceName(remoteName, candidate), true); rErr == nil {
					targetBranch = candidate
					break
				}
			}
		}
	}

	var remoteHash plumbing.Hash
	if targetBranch != "" {
		if ref, rErr := repo.Reference(plumbing.NewRemoteReferenceName(remoteName, targetBranch), true); rErr == nil {
			remoteHash = ref.Hash()
		}
	}

	wt, wtErr := repo.Worktree()
	dirtyCount := 0
	if wtErr == nil {
		if st, stErr := wt.Status(); stErr == nil {
			for relPath, fs := range st {
				norm := strings.ReplaceAll(relPath, "\\", "/")
				if norm == "" || HasIgnoredDirSegment(norm) {
					continue
				}
				if fs.Worktree != git.Unmodified || fs.Staging != git.Unmodified {
					dirtyCount++
				}
			}
		}
	}

	var (
		fastForwarded  bool
		dirtySkippedFF bool
	)

	if headUnborn {
		if checkoutBranch != "" && !remoteHash.IsZero() && wt != nil {
			localRef := plumbing.NewBranchReferenceName(checkoutBranch)
			_ = repo.Storer.SetReference(plumbing.NewHashReference(localRef, remoteHash))
			if err := wt.Checkout(&git.CheckoutOptions{Branch: localRef}); err != nil {
				return domain.GitSyncResult{}, domain.InternalError("builtin checkout task branch failed", err)
			}
		} else if !remoteHash.IsZero() && targetBranch != "" && wt != nil {
			localRef := plumbing.NewBranchReferenceName(targetBranch)
			if _, lErr := repo.Reference(localRef, true); lErr != nil {
				_ = repo.Storer.SetReference(plumbing.NewHashReference(localRef, remoteHash))
			}
			_ = wt.Checkout(&git.CheckoutOptions{Branch: localRef})
		}
	} else {
		// Safe clean fast-forward on targetBranch when ffOnly is enabled.
		if ffOnly && !remoteHash.IsZero() && curBranch != "" && curBranch == targetBranch && headRef.Hash() != remoteHash {
			if dirtyCount > 0 {
				dirtySkippedFF = true
			} else if wt != nil {
				_, _, isAnc := computeBuiltinAheadBehind(repo, headRef.Hash(), remoteHash)
				if isAnc {
					localRef := plumbing.NewBranchReferenceName(targetBranch)
					if err := repo.Storer.SetReference(plumbing.NewHashReference(localRef, remoteHash)); err == nil {
						if err := wt.Reset(&git.ResetOptions{Commit: remoteHash, Mode: git.HardReset}); err == nil {
							fastForwarded = true
						}
					}
				}
			}
		}

		// Optional bot/* task branch creation/switch.
		if checkoutBranch != "" && curBranch != checkoutBranch && wt != nil {
			branchRef := plumbing.NewBranchReferenceName(checkoutBranch)
			if _, bErr := repo.Reference(branchRef, true); bErr == nil {
				if err := wt.Checkout(&git.CheckoutOptions{Branch: branchRef, Keep: true}); err != nil {
					return domain.GitSyncResult{}, domain.InternalError("builtin checkout task branch failed", err)
				}
			} else {
				baseHash := headRef.Hash()
				if !remoteHash.IsZero() && dirtyCount == 0 {
					baseHash = remoteHash
				}
				if err := repo.Storer.SetReference(plumbing.NewHashReference(branchRef, baseHash)); err != nil {
					return domain.GitSyncResult{}, domain.InternalError("builtin create task branch failed", err)
				}
				if dirtyCount == 0 {
					if err := wt.Checkout(&git.CheckoutOptions{Branch: branchRef}); err != nil {
						return domain.GitSyncResult{}, domain.InternalError("builtin checkout new task branch failed", err)
					}
				} else {
					if err := repo.Storer.SetReference(plumbing.NewSymbolicReference(plumbing.HEAD, branchRef)); err != nil {
						return domain.GitSyncResult{}, domain.InternalError("builtin switch HEAD to task branch failed", err)
					}
				}
			}
		}
	}

	finalBranch := readCurrentBranch(repo)
	headCommit := ""
	var ahead, behind int
	if h, hErr := repo.Head(); hErr == nil {
		headCommit = h.Hash().String()
		compareHash := remoteHash
		if finalBranch != "" {
			if bRef, rErr := repo.Reference(plumbing.NewRemoteReferenceName(remoteName, finalBranch), true); rErr == nil {
				compareHash = bRef.Hash()
			}
		}
		if !compareHash.IsZero() {
			ahead, behind, _ = computeBuiltinAheadBehind(repo, h.Hash(), compareHash)
		}
	}

	res := domain.GitSyncResult{
		Engine:         "builtin",
		RemoteName:     remoteName,
		Branch:         finalBranch,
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

func (c *BuiltinClient) PushBranch(ctx context.Context, dir string, botID string, req domain.GitPushBranchRequest, auth AuthContext) (domain.GitPushBranchResult, error) {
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
