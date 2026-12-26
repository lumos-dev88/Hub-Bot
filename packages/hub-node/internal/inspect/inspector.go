package inspect

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/gitclient"
)

const (
	MaxDiffBytes         = 256 * 1024 // 256 KB
	MaxReadBytes         = 128 * 1024 // 128 KB
	MaxReadSourceBytes   = 4 * 1024 * 1024
	MaxListEntries       = 500
	DefaultListDepth     = 2
	MaxListDepth         = 5
	DefaultGrepResults   = 100
	MaxGrepResults       = 200
	GrepTimeout          = 5 * time.Second
	MaxGrepFileBytes     = 2 * 1024 * 1024
	MaxGrepLineChars     = 500
	MaxSnapshotFiles     = 5000
	MaxSnapshotFileBytes = 2 * 1024 * 1024
)

type snapshotEntry struct {
	SizeBytes     int64
	MtimeUnixNano int64
	SHA256        string
	Binary        bool
	Text          string // stored when !Binary && SizeBytes <= MaxDiffBytes for unified diffs
}

type dirBaseline struct {
	BaseTime string
	Files    map[string]snapshotEntry
}

// Inspector provides Go 1.24 os.OpenRoot-confined read-only code inspection and change diffing.
type Inspector struct {
	gitClient gitclient.Client

	mu        sync.Mutex
	baselines map[string]*dirBaseline
}

func New(gitClient gitclient.Client) *Inspector {
	if gitClient == nil {
		gitClient = gitclient.NewClient("")
	}
	return &Inspector{
		gitClient: gitClient,
		baselines: make(map[string]*dirBaseline),
	}
}

// sanitizeRelPath rejects absolute paths, Windows drive prefixes, NUL bytes, and ".." traversal.
func sanitizeRelPath(raw string, allowEmpty bool) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "." {
		if allowEmpty {
			return "", nil
		}
		return "", domain.ValidationError("path is required", map[string]any{"field": "path"})
	}
	if strings.ContainsRune(trimmed, 0) {
		return "", domain.ForbiddenErrorWithDetails("path contains NUL byte", map[string]any{"field": "path"})
	}
	if domain.IsUNCNetworkPath(trimmed) {
		return "", domain.ValidationError("UNC network paths are forbidden", map[string]any{"field": "path"})
	}
	norm := strings.ReplaceAll(trimmed, "\\", "/")
	if strings.HasPrefix(norm, "/") || filepath.IsAbs(trimmed) {
		return "", domain.ForbiddenErrorWithDetails("absolute paths are forbidden", map[string]any{"field": "path"})
	}
	// Block Windows drive letters like C:foo or C:/foo on all platforms.
	if len(norm) >= 2 && norm[1] == ':' && ((norm[0] >= 'a' && norm[0] <= 'z') || (norm[0] >= 'A' && norm[0] <= 'Z')) {
		return "", domain.ForbiddenErrorWithDetails("drive-qualified paths are forbidden", map[string]any{"field": "path"})
	}
	for _, seg := range strings.Split(norm, "/") {
		if seg == ".." {
			return "", domain.ForbiddenErrorWithDetails("path traversal (..) is forbidden", map[string]any{"field": "path"})
		}
	}
	cleaned := path.Clean(norm)
	if cleaned == "." || cleaned == "" {
		if allowEmpty {
			return "", nil
		}
		return "", domain.ValidationError("path is required", map[string]any{"field": "path"})
	}
	if cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return "", domain.ForbiddenErrorWithDetails("path traversal (..) is forbidden", map[string]any{"field": "path"})
	}
	return cleaned, nil
}

func mapRootOpenErr(relPath string, err error) error {
	if err == nil {
		return nil
	}
	if os.IsNotExist(err) {
		return domain.NotFoundError(fmt.Sprintf("path not found: %s", relPath))
	}
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "escapes from parent") ||
		strings.Contains(msg, "path escapes") ||
		strings.Contains(msg, "invalid path") ||
		os.IsPermission(err) {
		return domain.ForbiddenErrorWithDetails(fmt.Sprintf("path escapes workingDir or access denied: %s", relPath), map[string]any{"path": relPath})
	}
	return domain.InternalError("failed to open path", err)
}

// InspectChanges inspects changed files in Git mode (with --no-ext-diff) or snapshot mode (no .git).
func (ins *Inspector) InspectChanges(ctx context.Context, botID, workingDir string, req domain.InspectChangesRequest) (domain.InspectChangesResult, error) {
	if domain.IsUNCNetworkPath(workingDir) {
		return domain.InspectChangesResult{}, domain.ValidationError("UNC network paths are forbidden", map[string]any{"field": "workingDir"})
	}
	selectedPath, err := sanitizeRelPath(req.Path, true)
	if err != nil {
		return domain.InspectChangesResult{}, err
	}
	if selectedPath != "" && gitclient.IsSensitivePath(selectedPath) {
		return domain.InspectChangesResult{}, domain.ForbiddenErrorWithDetails("access to sensitive file is forbidden", map[string]any{"path": selectedPath})
	}

	engineInfo := ins.gitClient.EngineInfo()
	if ins.gitClient.IsGitRepo(workingDir) {
		return ins.inspectGit(ctx, botID, workingDir, engineInfo, selectedPath)
	}
	return ins.inspectSnapshot(botID, workingDir, engineInfo, selectedPath, req.RefreshBaseline)
}

func (ins *Inspector) inspectGit(ctx context.Context, botID, workingDir string, engineInfo domain.GitEngineInfo, selectedPath string) (domain.InspectChangesResult, error) {
	summary, err := ins.gitClient.Status(ctx, workingDir)
	if err != nil {
		return domain.InspectChangesResult{}, domain.InternalError("git status failed", err)
	}

	filtered := make([]domain.ChangedFileEntry, 0, len(summary.Files))
	skipped := 0
	var selectedEntry *domain.ChangedFileEntry
	for _, f := range summary.Files {
		if gitclient.IsSensitivePath(f.Path) {
			skipped++
			continue
		}
		filtered = append(filtered, f)
		if f.Path == selectedPath {
			c := f
			selectedEntry = &c
		}
	}

	res := domain.InspectChangesResult{
		BotID:          botID,
		WorkingDir:     workingDir,
		Mode:           "git",
		GitEngine:      engineInfo,
		Branch:         summary.Branch,
		BehindCount:    summary.BehindCount,
		AheadCount:     summary.AheadCount,
		TrackingRemote: summary.TrackingRemote,
		Files:          filtered,
		TotalFiles:     len(filtered),
		SkippedCount:   skipped,
	}

	if selectedPath == "" {
		return res, nil
	}

	res.SelectedPath = selectedPath

	// Verify path containment via Go 1.24 os.OpenRoot for any non-deleted target.
	root, err := os.OpenRoot(workingDir)
	if err != nil {
		return domain.InspectChangesResult{}, domain.InternalError("open workingDir root failed", err)
	}
	defer root.Close()

	isDeleted := selectedEntry != nil && selectedEntry.Status == "deleted"
	isUntracked := selectedEntry != nil && selectedEntry.Status == "untracked"

	if !isDeleted {
		statInfo, statErr := root.Stat(selectedPath)
		if statErr != nil {
			// If file is missing on disk and not marked deleted in git status, surface clean error.
			return domain.InspectChangesResult{}, mapRootOpenErr(selectedPath, statErr)
		}
		if statInfo.IsDir() {
			return domain.InspectChangesResult{}, domain.ValidationError("selected path is a directory", map[string]any{"path": selectedPath})
		}
	}

	if isUntracked {
		f, openErr := root.Open(selectedPath)
		if openErr != nil {
			return domain.InspectChangesResult{}, mapRootOpenErr(selectedPath, openErr)
		}
		raw, readErr := io.ReadAll(io.LimitReader(f, MaxDiffBytes+1))
		_ = f.Close()
		if readErr != nil {
			return domain.InspectChangesResult{}, domain.InternalError("read untracked file failed", readErr)
		}
		if gitclient.IsBinaryData(raw) {
			res.Binary = true
			return res, nil
		}
		overCap := len(raw) > MaxDiffBytes
		if overCap {
			raw = raw[:MaxDiffBytes]
		}
		diffText, trunc := gitclient.BuildAddedFilePreview(selectedPath, string(raw), MaxDiffBytes)
		res.Diff = diffText
		res.Truncated = trunc || overCap
		return res, nil
	}

	diffText, isBin, trunc, diffErr := ins.gitClient.FileDiff(ctx, workingDir, selectedPath, MaxDiffBytes)
	if diffErr != nil {
		return domain.InspectChangesResult{}, domain.InternalError("git diff failed", diffErr)
	}
	res.Binary = isBin
	res.Diff = diffText
	res.Truncated = trunc
	return res, nil
}

func (ins *Inspector) inspectSnapshot(botID, workingDir string, engineInfo domain.GitEngineInfo, selectedPath string, refreshBaseline bool) (domain.InspectChangesResult, error) {
	currentFiles, skipped, listTrunc, err := scanDirSnapshot(workingDir)
	if err != nil {
		return domain.InspectChangesResult{}, err
	}

	ins.mu.Lock()
	base, exists := ins.baselines[workingDir]
	if !exists || refreshBaseline {
		now := time.Now().UTC().Format(time.RFC3339Nano)
		base = &dirBaseline{
			BaseTime: now,
			Files:    currentFiles,
		}
		ins.baselines[workingDir] = base
		ins.mu.Unlock()
		return domain.InspectChangesResult{
			BotID:        botID,
			WorkingDir:   workingDir,
			Mode:         "snapshot",
			GitEngine:    engineInfo,
			BaseTime:     now,
			Files:        []domain.ChangedFileEntry{},
			TotalFiles:   0,
			SkippedCount: skipped,
			Truncated:    listTrunc,
		}, nil
	}
	// Copy baseline map reference snapshot for safe concurrent reads.
	baseTime := base.BaseTime
	baseCopy := make(map[string]snapshotEntry, len(base.Files))
	for k, v := range base.Files {
		baseCopy[k] = v
	}
	ins.mu.Unlock()

	changed := make([]domain.ChangedFileEntry, 0)
	for rel, cur := range currentFiles {
		prev, ok := baseCopy[rel]
		if !ok {
			changed = append(changed, domain.ChangedFileEntry{
				Path:      rel,
				Status:    "added",
				SizeBytes: cur.SizeBytes,
				Binary:    cur.Binary,
			})
			continue
		}
		if cur.SizeBytes != prev.SizeBytes || cur.SHA256 != prev.SHA256 {
			changed = append(changed, domain.ChangedFileEntry{
				Path:      rel,
				Status:    "modified",
				SizeBytes: cur.SizeBytes,
				Binary:    cur.Binary,
			})
		}
	}
	for rel, prev := range baseCopy {
		if _, ok := currentFiles[rel]; !ok {
			changed = append(changed, domain.ChangedFileEntry{
				Path:      rel,
				Status:    "deleted",
				SizeBytes: prev.SizeBytes,
				Binary:    prev.Binary,
			})
		}
	}
	sort.Slice(changed, func(i, j int) bool {
		return changed[i].Path < changed[j].Path
	})

	res := domain.InspectChangesResult{
		BotID:        botID,
		WorkingDir:   workingDir,
		Mode:         "snapshot",
		GitEngine:    engineInfo,
		BaseTime:     baseTime,
		Files:        changed,
		TotalFiles:   len(changed),
		SkippedCount: skipped,
		Truncated:    listTrunc,
	}

	if selectedPath == "" {
		return res, nil
	}

	res.SelectedPath = selectedPath
	prev, hadPrev := baseCopy[selectedPath]
	cur, hasCur := currentFiles[selectedPath]

	if !hadPrev && !hasCur {
		// Validate path via os.OpenRoot so symlink escape returns 403 and missing file returns 404.
		root, rErr := os.OpenRoot(workingDir)
		if rErr != nil {
			return domain.InspectChangesResult{}, domain.InternalError("open workingDir root failed", rErr)
		}
		defer root.Close()
		if _, sErr := root.Stat(selectedPath); sErr != nil {
			return domain.InspectChangesResult{}, mapRootOpenErr(selectedPath, sErr)
		}
		return res, nil
	}

	if (hasCur && cur.Binary) || (hadPrev && prev.Binary) {
		res.Binary = true
		return res, nil
	}

	oldText := prev.Text
	newText := cur.Text
	overCap := false

	// If current text wasn't cached because it exceeded MaxDiffBytes, read bounded prefix via os.OpenRoot.
	if hasCur && newText == "" && cur.SizeBytes > 0 {
		root, rErr := os.OpenRoot(workingDir)
		if rErr != nil {
			return domain.InspectChangesResult{}, domain.InternalError("open workingDir root failed", rErr)
		}
		defer root.Close()
		f, oErr := root.Open(selectedPath)
		if oErr != nil {
			return domain.InspectChangesResult{}, mapRootOpenErr(selectedPath, oErr)
		}
		raw, _ := io.ReadAll(io.LimitReader(f, MaxDiffBytes+1))
		_ = f.Close()
		if gitclient.IsBinaryData(raw) {
			res.Binary = true
			return res, nil
		}
		if len(raw) > MaxDiffBytes {
			raw = raw[:MaxDiffBytes]
			overCap = true
		}
		newText = string(raw)
	}

	diffText, trunc := gitclient.BuildUnifiedDiff(selectedPath, oldText, newText, MaxDiffBytes)
	res.Diff = diffText
	res.Truncated = trunc || overCap || listTrunc
	return res, nil
}

func scanDirSnapshot(workingDir string) (map[string]snapshotEntry, int, bool, error) {
	root, err := os.OpenRoot(workingDir)
	if err != nil {
		return nil, 0, false, domain.InternalError("open workingDir root failed", err)
	}
	defer root.Close()

	files := make(map[string]snapshotEntry)
	skipped := 0
	truncated := false

	var walk func(relDir string) error
	walk = func(relDir string) error {
		if truncated {
			return nil
		}
		openTarget := relDir
		if openTarget == "" {
			openTarget = "."
		}
		f, err := root.Open(openTarget)
		if err != nil {
			skipped++
			return nil
		}
		entries, err := f.ReadDir(-1)
		_ = f.Close()
		if err != nil {
			skipped++
			return nil
		}
		sort.Slice(entries, func(i, j int) bool {
			return entries[i].Name() < entries[j].Name()
		})

		for _, entry := range entries {
			if len(files) >= MaxSnapshotFiles {
				truncated = true
				return nil
			}
			name := entry.Name()
			// Never follow symlinks/junctions during snapshot traversal.
			if entry.Type()&os.ModeSymlink != 0 {
				skipped++
				continue
			}
			childRel := name
			if relDir != "" {
				childRel = relDir + "/" + name
			}
			if entry.IsDir() {
				if gitclient.IsIgnoredDir(name) {
					skipped++
					continue
				}
				if err := walk(childRel); err != nil {
					return err
				}
				continue
			}
			if gitclient.IsSensitivePath(childRel) {
				skipped++
				continue
			}
			info, statErr := root.Stat(childRel)
			if statErr != nil || info.IsDir() {
				skipped++
				continue
			}
			size := info.Size()
			if size > MaxSnapshotFileBytes {
				// Skip >2MB binary/huge files in lightweight snapshot mode.
				skipped++
				continue
			}
			fileHandle, openErr := root.Open(childRel)
			if openErr != nil {
				skipped++
				continue
			}
			raw, readErr := io.ReadAll(io.LimitReader(fileHandle, MaxSnapshotFileBytes+1))
			_ = fileHandle.Close()
			if readErr != nil {
				skipped++
				continue
			}
			isBin := gitclient.IsBinaryData(raw)
			sum := sha256.Sum256(raw)
			snap := snapshotEntry{
				SizeBytes:     size,
				MtimeUnixNano: info.ModTime().UnixNano(),
				SHA256:        hex.EncodeToString(sum[:]),
				Binary:        isBin,
			}
			if !isBin && len(raw) <= MaxDiffBytes {
				snap.Text = string(raw)
			}
			files[childRel] = snap
		}
		return nil
	}

	if err := walk(""); err != nil {
		return nil, skipped, truncated, err
	}
	return files, skipped, truncated, nil
}

// ListFiles lists directory contents confined strictly inside workingDir via os.OpenRoot.
func (ins *Inspector) ListFiles(_ context.Context, botID, workingDir, relPath string, maxDepth int) (domain.ListFilesResult, error) {
	if domain.IsUNCNetworkPath(workingDir) {
		return domain.ListFilesResult{}, domain.ValidationError("UNC network paths are forbidden", map[string]any{"field": "workingDir"})
	}
	cleaned, err := sanitizeRelPath(relPath, true)
	if err != nil {
		return domain.ListFilesResult{}, err
	}
	if cleaned != "" && gitclient.IsSensitivePath(cleaned) {
		return domain.ListFilesResult{}, domain.ForbiddenErrorWithDetails("access to sensitive path is forbidden", map[string]any{"path": cleaned})
	}
	if maxDepth <= 0 {
		maxDepth = DefaultListDepth
	}
	if maxDepth > MaxListDepth {
		maxDepth = MaxListDepth
	}

	root, err := os.OpenRoot(workingDir)
	if err != nil {
		return domain.ListFilesResult{}, domain.InternalError("open workingDir root failed", err)
	}
	defer root.Close()

	startTarget := cleaned
	if startTarget == "" {
		startTarget = "."
	}
	startInfo, err := root.Stat(startTarget)
	if err != nil {
		return domain.ListFilesResult{}, mapRootOpenErr(cleaned, err)
	}
	if !startInfo.IsDir() {
		return domain.ListFilesResult{}, domain.ValidationError("path is not a directory", map[string]any{"path": cleaned})
	}

	entries := make([]domain.FileEntry, 0, 64)
	truncated := false

	var walk func(relDir string, depth int)
	walk = func(relDir string, depth int) {
		if depth > maxDepth || truncated {
			return
		}
		openTarget := relDir
		if openTarget == "" {
			openTarget = "."
		}
		f, err := root.Open(openTarget)
		if err != nil {
			return
		}
		dirEntries, err := f.ReadDir(-1)
		_ = f.Close()
		if err != nil {
			return
		}
		sort.Slice(dirEntries, func(i, j int) bool {
			if dirEntries[i].IsDir() != dirEntries[j].IsDir() {
				return dirEntries[i].IsDir()
			}
			return dirEntries[i].Name() < dirEntries[j].Name()
		})

		for _, de := range dirEntries {
			if len(entries) >= MaxListEntries {
				truncated = true
				return
			}
			name := de.Name()
			if de.Type()&os.ModeSymlink != 0 {
				continue
			}
			childRel := name
			if relDir != "" {
				childRel = relDir + "/" + name
			}
			if de.IsDir() {
				if gitclient.IsIgnoredDir(name) {
					continue
				}
				entries = append(entries, domain.FileEntry{
					Path:  childRel,
					Name:  name,
					IsDir: true,
				})
				if depth < maxDepth {
					walk(childRel, depth+1)
				}
				continue
			}
			if gitclient.IsSensitivePath(childRel) {
				continue
			}
			var size int64
			if info, statErr := root.Stat(childRel); statErr == nil {
				size = info.Size()
			}
			entries = append(entries, domain.FileEntry{
				Path:      childRel,
				Name:      name,
				IsDir:     false,
				SizeBytes: size,
			})
		}
	}

	walk(cleaned, 1)

	return domain.ListFilesResult{
		BotID:     botID,
		Root:      cleaned,
		Entries:   entries,
		Truncated: truncated,
	}, nil
}

// ReadFile reads a text file (or line range) confined inside workingDir via os.OpenRoot, capped at 128 KB.
func (ins *Inspector) ReadFile(_ context.Context, botID, workingDir, relPath string, startLine, endLine int) (domain.ReadFileResult, error) {
	if domain.IsUNCNetworkPath(workingDir) {
		return domain.ReadFileResult{}, domain.ValidationError("UNC network paths are forbidden", map[string]any{"field": "workingDir"})
	}
	cleaned, err := sanitizeRelPath(relPath, false)
	if err != nil {
		return domain.ReadFileResult{}, err
	}
	if gitclient.IsSensitivePath(cleaned) {
		return domain.ReadFileResult{}, domain.ForbiddenErrorWithDetails("access to sensitive file is forbidden", map[string]any{"path": cleaned})
	}

	root, err := os.OpenRoot(workingDir)
	if err != nil {
		return domain.ReadFileResult{}, domain.InternalError("open workingDir root failed", err)
	}
	defer root.Close()

	info, err := root.Stat(cleaned)
	if err != nil {
		return domain.ReadFileResult{}, mapRootOpenErr(cleaned, err)
	}
	if info.IsDir() {
		return domain.ReadFileResult{}, domain.ValidationError("path is a directory", map[string]any{"path": cleaned})
	}

	f, err := root.Open(cleaned)
	if err != nil {
		return domain.ReadFileResult{}, mapRootOpenErr(cleaned, err)
	}
	defer f.Close()

	raw, err := io.ReadAll(io.LimitReader(f, MaxReadSourceBytes+1))
	if err != nil {
		return domain.ReadFileResult{}, domain.InternalError("read file failed", err)
	}
	sourceTruncated := len(raw) > MaxReadSourceBytes
	if sourceTruncated {
		raw = raw[:MaxReadSourceBytes]
	}

	if gitclient.IsBinaryData(raw) {
		return domain.ReadFileResult{
			BotID:  botID,
			Path:   cleaned,
			Binary: true,
		}, nil
	}

	text := strings.ReplaceAll(string(raw), "\r\n", "\n")
	var lines []string
	if text == "" {
		lines = []string{}
	} else {
		trimmedTrailing := strings.TrimSuffix(text, "\n")
		lines = strings.Split(trimmedTrailing, "\n")
	}
	totalLines := len(lines)

	if totalLines == 0 {
		return domain.ReadFileResult{
			BotID:      botID,
			Path:       cleaned,
			Content:    "",
			TotalLines: 0,
			StartLine:  0,
			EndLine:    0,
			Truncated:  sourceTruncated,
			Binary:     false,
		}, nil
	}

	if startLine <= 0 {
		startLine = 1
	}
	if startLine > totalLines {
		startLine = totalLines
	}
	if endLine <= 0 || endLine > totalLines {
		endLine = totalLines
	}
	if endLine < startLine {
		return domain.ReadFileResult{}, domain.ValidationError("endLine must be >= startLine", map[string]any{"field": "endLine"})
	}

	var b strings.Builder
	truncated := sourceTruncated
	actualEnd := startLine - 1
	for ln := startLine; ln <= endLine; ln++ {
		segment := lines[ln-1]
		extra := len(segment)
		if b.Len() > 0 {
			extra++ // newline separator
		}
		if b.Len()+extra > MaxReadBytes {
			remaining := MaxReadBytes - b.Len()
			if b.Len() > 0 && remaining > 0 {
				b.WriteByte('\n')
				remaining--
			}
			if remaining > 0 && len(segment) > 0 {
				b.WriteString(truncateUTF8Safe(segment, remaining))
				actualEnd = ln
			}
			truncated = true
			break
		}
		if b.Len() > 0 {
			b.WriteByte('\n')
		}
		b.WriteString(segment)
		actualEnd = ln
	}
	if actualEnd < startLine {
		actualEnd = startLine
	}

	return domain.ReadFileResult{
		BotID:      botID,
		Path:       cleaned,
		Content:    b.String(),
		TotalLines: totalLines,
		StartLine:  startLine,
		EndLine:    actualEnd,
		Truncated:  truncated,
		Binary:     false,
	}, nil
}

// GrepFiles performs case-insensitive literal substring search inside workingDir via os.OpenRoot,
// strictly bounded by a 5s timeout and 200 matches.
func (ins *Inspector) GrepFiles(ctx context.Context, botID, workingDir, query, relPath string, maxResults int) (domain.GrepFilesResult, error) {
	if domain.IsUNCNetworkPath(workingDir) {
		return domain.GrepFilesResult{}, domain.ValidationError("UNC network paths are forbidden", map[string]any{"field": "workingDir"})
	}
	trimmedQuery := strings.TrimSpace(query)
	if trimmedQuery == "" {
		return domain.GrepFilesResult{}, domain.ValidationError("query is required", map[string]any{"field": "query"})
	}
	cleaned, err := sanitizeRelPath(relPath, true)
	if err != nil {
		return domain.GrepFilesResult{}, err
	}
	if cleaned != "" && gitclient.IsSensitivePath(cleaned) {
		return domain.GrepFilesResult{}, domain.ForbiddenErrorWithDetails("access to sensitive path is forbidden", map[string]any{"path": cleaned})
	}
	if maxResults <= 0 {
		maxResults = DefaultGrepResults
	}
	if maxResults > MaxGrepResults {
		maxResults = MaxGrepResults
	}

	grepCtx, cancel := context.WithTimeout(ctx, GrepTimeout)
	defer cancel()

	root, err := os.OpenRoot(workingDir)
	if err != nil {
		return domain.GrepFilesResult{}, domain.InternalError("open workingDir root failed", err)
	}
	defer root.Close()

	lowerQuery := strings.ToLower(trimmedQuery)
	matches := make([]domain.GrepMatch, 0, 32)
	truncated := false

	scanFile := func(fileRel string) {
		if truncated || grepCtx.Err() != nil {
			truncated = true
			return
		}
		if gitclient.IsSensitivePath(fileRel) {
			return
		}
		info, statErr := root.Stat(fileRel)
		if statErr != nil || info.IsDir() || info.Size() > MaxGrepFileBytes {
			return
		}
		f, openErr := root.Open(fileRel)
		if openErr != nil {
			return
		}
		defer f.Close()

		reader := bufio.NewReaderSize(f, 32*1024)
		peek, _ := reader.Peek(4096)
		if gitclient.IsBinaryData(peek) {
			return
		}

		lineNum := 0
		for {
			if grepCtx.Err() != nil {
				truncated = true
				return
			}
			line, rErr := reader.ReadString('\n')
			if len(line) > 0 {
				lineNum++
				cleanLine := strings.TrimRight(line, "\r\n")
				if strings.Contains(strings.ToLower(cleanLine), lowerQuery) {
					if len(cleanLine) > MaxGrepLineChars {
						cleanLine = truncateUTF8Safe(cleanLine, MaxGrepLineChars)
					}
					matches = append(matches, domain.GrepMatch{
						Path: fileRel,
						Line: lineNum,
						Text: cleanLine,
					})
					if len(matches) >= maxResults {
						truncated = true
						return
					}
				}
			}
			if rErr != nil {
				if !errors.Is(rErr, io.EOF) {
					return
				}
				break
			}
		}
	}

	startTarget := cleaned
	if startTarget == "" {
		startTarget = "."
	}
	startInfo, err := root.Stat(startTarget)
	if err != nil {
		return domain.GrepFilesResult{}, mapRootOpenErr(cleaned, err)
	}
	if !startInfo.IsDir() {
		scanFile(cleaned)
		return domain.GrepFilesResult{
			BotID:     botID,
			Query:     trimmedQuery,
			Matches:   matches,
			Truncated: truncated,
		}, nil
	}

	var walk func(relDir string)
	walk = func(relDir string) {
		if truncated || grepCtx.Err() != nil {
			truncated = true
			return
		}
		openTarget := relDir
		if openTarget == "" {
			openTarget = "."
		}
		f, err := root.Open(openTarget)
		if err != nil {
			return
		}
		dirEntries, err := f.ReadDir(-1)
		_ = f.Close()
		if err != nil {
			return
		}
		sort.Slice(dirEntries, func(i, j int) bool {
			return dirEntries[i].Name() < dirEntries[j].Name()
		})
		for _, de := range dirEntries {
			if truncated || grepCtx.Err() != nil {
				truncated = true
				return
			}
			if de.Type()&os.ModeSymlink != 0 {
				continue
			}
			name := de.Name()
			childRel := name
			if relDir != "" {
				childRel = relDir + "/" + name
			}
			if de.IsDir() {
				if gitclient.IsIgnoredDir(name) {
					continue
				}
				walk(childRel)
				continue
			}
			scanFile(childRel)
		}
	}

	walk(cleaned)

	return domain.GrepFilesResult{
		BotID:     botID,
		Query:     trimmedQuery,
		Matches:   matches,
		Truncated: truncated,
	}, nil
}

func truncateUTF8Safe(s string, maxBytes int) string {
	if maxBytes <= 0 || len(s) <= maxBytes {
		return s
	}
	cut := maxBytes
	for cut > 0 && (s[cut]&0xC0) == 0x80 {
		cut--
	}
	return s[:cut]
}
