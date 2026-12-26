package inspect

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/gitclient"
)

func TestOpenRootTraversalSymlinkAndSensitiveBlacklist(t *testing.T) {
	outsideDir := t.TempDir()
	outsideSecret := filepath.Join(outsideDir, "outside.txt")
	if err := os.WriteFile(outsideSecret, []byte("top-secret-outside"), 0o600); err != nil {
		t.Fatalf("write outside file: %v", err)
	}

	workDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(workDir, "hello.txt"), []byte("line1\nline2\nline3\n"), 0o600); err != nil {
		t.Fatalf("write hello.txt: %v", err)
	}
	for _, sens := range []string{".env", ".ENV.local", "server.key", "cert.pem", "id_rsa", ".npmrc", ".netrc"} {
		if err := os.WriteFile(filepath.Join(workDir, sens), []byte("SECRET_DATA"), 0o600); err != nil {
			t.Fatalf("write %s: %v", sens, err)
		}
	}
	if err := os.MkdirAll(filepath.Join(workDir, "node_modules", "pkg"), 0o700); err != nil {
		t.Fatalf("mkdir node_modules: %v", err)
	}
	if err := os.WriteFile(filepath.Join(workDir, "node_modules", "pkg", "index.js"), []byte("needle"), 0o600); err != nil {
		t.Fatalf("write node_modules file: %v", err)
	}

	// Create symlink escaping workingDir
	escapeLink := filepath.Join(workDir, "escape-link.txt")
	hasSymlink := false
	if runtime.GOOS != "windows" {
		if err := os.Symlink(outsideSecret, escapeLink); err == nil {
			hasSymlink = true
		}
	}

	ins := New(gitclient.NewClient("builtin"))
	ctx := context.Background()

	// 1. Block .. traversal
	for _, badPath := range []string{"../outside.txt", "sub/../../outside.txt", "/etc/passwd", "C:\\Windows\\win.ini"} {
		_, err := ins.ReadFile(ctx, "nbot-1", workDir, badPath, 0, 0)
		var appErr *domain.AppError
		if !errors.As(err, &appErr) || appErr.Code != domain.ErrForbidden {
			t.Fatalf("expected 403 FORBIDDEN for traversal path %q, got %v", badPath, err)
		}
	}

	// 2. Block symlink escaping workingDir via Go 1.24 os.OpenRoot
	if hasSymlink {
		_, err := ins.ReadFile(ctx, "nbot-1", workDir, "escape-link.txt", 0, 0)
		var appErr *domain.AppError
		if !errors.As(err, &appErr) || appErr.Code != domain.ErrForbidden {
			t.Fatalf("expected 403 FORBIDDEN for symlink escape, got %v", err)
		}
	}

	// 3. Sensitive file blacklist -> 403 FORBIDDEN on read_file & inspect_changes(path=...)
	for _, sens := range []string{".env", ".ENV.local", "server.key", "cert.pem", "id_rsa", ".npmrc", ".netrc", ".git/config"} {
		_, err := ins.ReadFile(ctx, "nbot-1", workDir, sens, 0, 0)
		var appErr *domain.AppError
		if !errors.As(err, &appErr) || appErr.Code != domain.ErrForbidden {
			t.Fatalf("expected 403 FORBIDDEN on read_file(%q), got %v", sens, err)
		}
		_, err = ins.InspectChanges(ctx, "nbot-1", workDir, domain.InspectChangesRequest{Path: sens})
		if !errors.As(err, &appErr) || appErr.Code != domain.ErrForbidden {
			t.Fatalf("expected 403 FORBIDDEN on inspect_changes(%q), got %v", sens, err)
		}
	}

	// 4. list_files skips sensitive files, node_modules, and symlinks
	listRes, err := ins.ListFiles(ctx, "nbot-1", workDir, "", 3)
	if err != nil {
		t.Fatalf("ListFiles: %v", err)
	}
	if len(listRes.Entries) != 1 || listRes.Entries[0].Path != "hello.txt" {
		t.Fatalf("expected only hello.txt in list_files, got %+v", listRes.Entries)
	}

	// 5. grep_files skips sensitive files & node_modules
	grepRes, err := ins.GrepFiles(ctx, "nbot-1", workDir, "SECRET_DATA", "", 50)
	if err != nil {
		t.Fatalf("GrepFiles: %v", err)
	}
	if len(grepRes.Matches) != 0 {
		t.Fatalf("expected 0 matches in sensitive files, got %+v", grepRes.Matches)
	}
	grepNeedle, err := ins.GrepFiles(ctx, "nbot-1", workDir, "needle", "", 50)
	if err != nil || len(grepNeedle.Matches) != 0 {
		t.Fatalf("expected node_modules skipped in grep, got %+v err=%v", grepNeedle, err)
	}
}

func TestReadFileCapsLineRangeBinaryAndGrepCaps(t *testing.T) {
	workDir := t.TempDir()
	// File exceeding 128 KB
	bigLines := strings.Repeat("0123456789abcdef0123456789abcdef\n", 6000) // ~198 KB
	if err := os.WriteFile(filepath.Join(workDir, "big.txt"), []byte(bigLines), 0o600); err != nil {
		t.Fatalf("write big.txt: %v", err)
	}
	// Binary file
	if err := os.WriteFile(filepath.Join(workDir, "img.bin"), []byte{0x89, 0x50, 0x00, 0x47, 0x0d}, 0o600); err != nil {
		t.Fatalf("write img.bin: %v", err)
	}
	// File with 250 matching lines for grep cap
	grepData := strings.Repeat("HelloWorld match line\n", 250)
	if err := os.WriteFile(filepath.Join(workDir, "many.txt"), []byte(grepData), 0o600); err != nil {
		t.Fatalf("write many.txt: %v", err)
	}

	ins := New(gitclient.NewClient("builtin"))
	ctx := context.Background()

	// 128 KB hard cap
	bigRes, err := ins.ReadFile(ctx, "nbot-1", workDir, "big.txt", 0, 0)
	if err != nil {
		t.Fatalf("ReadFile big.txt: %v", err)
	}
	if !bigRes.Truncated || len(bigRes.Content) > MaxReadBytes {
		t.Fatalf("expected truncated <= %d bytes, got truncated=%v len=%d", MaxReadBytes, bigRes.Truncated, len(bigRes.Content))
	}

	// Line range slice
	rangeRes, err := ins.ReadFile(ctx, "nbot-1", workDir, "many.txt", 5, 10)
	if err != nil {
		t.Fatalf("ReadFile line range: %v", err)
	}
	if rangeRes.StartLine != 5 || rangeRes.EndLine != 10 || rangeRes.TotalLines != 250 || rangeRes.Truncated {
		t.Fatalf("unexpected line range result: %+v", rangeRes)
	}

	// Binary detection
	binRes, err := ins.ReadFile(ctx, "nbot-1", workDir, "img.bin", 0, 0)
	if err != nil || !binRes.Binary || binRes.Content != "" {
		t.Fatalf("expected binary=true empty content, got %+v err=%v", binRes, err)
	}

	// Grep 200-match hard cap (case-insensitive)
	grepRes, err := ins.GrepFiles(ctx, "nbot-1", workDir, "helloworld", "", 999)
	if err != nil {
		t.Fatalf("GrepFiles: %v", err)
	}
	if !grepRes.Truncated || len(grepRes.Matches) != MaxGrepResults {
		t.Fatalf("expected truncated=true len=%d, got truncated=%v len=%d", MaxGrepResults, grepRes.Truncated, len(grepRes.Matches))
	}
}

func TestSnapshotModeAddModifyDeleteDiffAndRefreshBaseline(t *testing.T) {
	workDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(workDir, "a.txt"), []byte("hello\nworld\n"), 0o600); err != nil {
		t.Fatalf("write a.txt: %v", err)
	}
	if err := os.WriteFile(filepath.Join(workDir, "b.txt"), []byte("to-delete\n"), 0o600); err != nil {
		t.Fatalf("write b.txt: %v", err)
	}

	ins := New(gitclient.NewClient("builtin"))
	ctx := context.Background()

	// 1. First call establishes baseline
	baseRes, err := ins.InspectChanges(ctx, "nbot-1", workDir, domain.InspectChangesRequest{})
	if err != nil {
		t.Fatalf("initial InspectChanges: %v", err)
	}
	if baseRes.Mode != "snapshot" || baseRes.BaseTime == "" || baseRes.TotalFiles != 0 {
		t.Fatalf("unexpected baseline result: %+v", baseRes)
	}

	// 2. Modify a.txt, delete b.txt, add c.txt
	if err := os.WriteFile(filepath.Join(workDir, "a.txt"), []byte("hello\nupdated\n"), 0o600); err != nil {
		t.Fatalf("modify a.txt: %v", err)
	}
	if err := os.Remove(filepath.Join(workDir, "b.txt")); err != nil {
		t.Fatalf("remove b.txt: %v", err)
	}
	if err := os.WriteFile(filepath.Join(workDir, "c.txt"), []byte("brand new\n"), 0o600); err != nil {
		t.Fatalf("add c.txt: %v", err)
	}

	res2, err := ins.InspectChanges(ctx, "nbot-1", workDir, domain.InspectChangesRequest{})
	if err != nil {
		t.Fatalf("second InspectChanges: %v", err)
	}
	if res2.TotalFiles != 3 || res2.Diff != "" {
		t.Fatalf("expected 3 changed files and empty diff when path omitted, got %+v", res2)
	}
	statusByPath := map[string]string{}
	for _, f := range res2.Files {
		statusByPath[f.Path] = f.Status
	}
	if statusByPath["a.txt"] != "modified" || statusByPath["b.txt"] != "deleted" || statusByPath["c.txt"] != "added" {
		t.Fatalf("unexpected snapshot statuses: %+v", statusByPath)
	}

	// 3. Lazy single-file diff on a.txt
	diffRes, err := ins.InspectChanges(ctx, "nbot-1", workDir, domain.InspectChangesRequest{Path: "a.txt"})
	if err != nil {
		t.Fatalf("InspectChanges path=a.txt: %v", err)
	}
	if !strings.Contains(diffRes.Diff, "-world") || !strings.Contains(diffRes.Diff, "+updated") {
		t.Fatalf("unexpected snapshot diff:\n%s", diffRes.Diff)
	}

	// 4. refreshBaseline resets change list to 0
	refRes, err := ins.InspectChanges(ctx, "nbot-1", workDir, domain.InspectChangesRequest{RefreshBaseline: true})
	if err != nil {
		t.Fatalf("refreshBaseline: %v", err)
	}
	if refRes.TotalFiles != 0 || refRes.BaseTime == "" {
		t.Fatalf("expected 0 changes after refreshBaseline, got %+v", refRes)
	}
}

func TestGitModeInspectChangesAndDiff256KBCap(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("system git not installed")
	}

	workDir := t.TempDir()
	for _, args := range [][]string{
		{"init"},
		{"config", "user.name", "Test"},
		{"config", "user.email", "test@local"},
	} {
		if out, err := exec.Command("git", append([]string{"-C", workDir}, args...)...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, string(out))
		}
	}
	if err := os.WriteFile(filepath.Join(workDir, "large.txt"), []byte("initial\n"), 0o600); err != nil {
		t.Fatalf("write large.txt: %v", err)
	}
	if out, err := exec.Command("git", "-C", workDir, "add", "large.txt").CombinedOutput(); err != nil {
		t.Fatalf("git add: %v %s", err, string(out))
	}
	if out, err := exec.Command("git", "-C", workDir, "commit", "-m", "init").CombinedOutput(); err != nil {
		t.Fatalf("git commit: %v %s", err, string(out))
	}

	// Modify large.txt with >300 KB of content + add an untracked file + add .env
	bigContent := bytes.Repeat([]byte("line-of-text-for-diff-truncation-test\n"), 9000)
	if err := os.WriteFile(filepath.Join(workDir, "large.txt"), bigContent, 0o600); err != nil {
		t.Fatalf("overwrite large.txt: %v", err)
	}
	if err := os.WriteFile(filepath.Join(workDir, "new.txt"), []byte("hello untracked\n"), 0o600); err != nil {
		t.Fatalf("write new.txt: %v", err)
	}
	if err := os.WriteFile(filepath.Join(workDir, ".env"), []byte("TOKEN=abc\n"), 0o600); err != nil {
		t.Fatalf("write .env: %v", err)
	}

	for _, engine := range []string{"system", "builtin"} {
		t.Run(engine, func(t *testing.T) {
			ins := New(gitclient.NewClient(engine))
			ctx := context.Background()

			listRes, err := ins.InspectChanges(ctx, "nbot-1", workDir, domain.InspectChangesRequest{})
			if err != nil {
				t.Fatalf("InspectChanges (%s): %v", engine, err)
			}
			if listRes.Mode != "git" || listRes.TotalFiles != 2 || listRes.SkippedCount != 1 || listRes.Diff != "" {
				t.Fatalf("unexpected git list result (%s): %+v", engine, listRes)
			}

			// Single-file diff on large.txt must cap at 256 KB
			diffRes, err := ins.InspectChanges(ctx, "nbot-1", workDir, domain.InspectChangesRequest{Path: "large.txt"})
			if err != nil {
				t.Fatalf("InspectChanges large.txt (%s): %v", engine, err)
			}
			if !diffRes.Truncated || len(diffRes.Diff) > MaxDiffBytes {
				t.Fatalf("expected diff truncated <= %d bytes (%s), got truncated=%v len=%d", MaxDiffBytes, engine, diffRes.Truncated, len(diffRes.Diff))
			}

			// Single-file untracked preview
			untrackedRes, err := ins.InspectChanges(ctx, "nbot-1", workDir, domain.InspectChangesRequest{Path: "new.txt"})
			if err != nil {
				t.Fatalf("InspectChanges new.txt (%s): %v", engine, err)
			}
			if !strings.Contains(untrackedRes.Diff, "+++ b/new.txt") || !strings.Contains(untrackedRes.Diff, "+hello untracked") {
				t.Fatalf("unexpected untracked preview (%s):\n%s", engine, untrackedRes.Diff)
			}
		})
	}
}

func TestInspectChangesReportsLocalBehindAndAheadCounts(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("system git not installed")
	}

	bareDir := filepath.Join(t.TempDir(), "remote.git")
	if out, err := exec.Command("git", "init", "--bare", bareDir).CombinedOutput(); err != nil {
		t.Fatalf("git init --bare: %v %s", err, string(out))
	}

	workDir := t.TempDir()
	runGit := func(dir string, args ...string) {
		t.Helper()
		if out, err := exec.Command("git", append([]string{"-C", dir}, args...)...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, string(out))
		}
	}
	runGit(workDir, "init", "-b", "main")
	runGit(workDir, "config", "user.name", "Test")
	runGit(workDir, "config", "user.email", "test@local")
	_ = os.WriteFile(filepath.Join(workDir, "f.txt"), []byte("1\n"), 0o600)
	runGit(workDir, "add", "f.txt")
	runGit(workDir, "commit", "-m", "c1")
	runGit(workDir, "remote", "add", "hub-internal", bareDir)
	runGit(workDir, "push", "hub-internal", "main:refs/heads/main")

	// Advance bare repo by 2 commits from a peer clone, then fetch locally without merging.
	peerDir := t.TempDir()
	runGit(peerDir, "clone", bareDir, ".")
	runGit(peerDir, "config", "user.name", "Peer")
	runGit(peerDir, "config", "user.email", "peer@local")
	_ = os.WriteFile(filepath.Join(peerDir, "f.txt"), []byte("2\n"), 0o600)
	runGit(peerDir, "add", "f.txt")
	runGit(peerDir, "commit", "-m", "c2")
	_ = os.WriteFile(filepath.Join(peerDir, "f.txt"), []byte("3\n"), 0o600)
	runGit(peerDir, "add", "f.txt")
	runGit(peerDir, "commit", "-m", "c3")
	runGit(peerDir, "push", "origin", "main")

	runGit(workDir, "fetch", "hub-internal")
	// Add 1 local commit so ahead=1, behind=2
	_ = os.WriteFile(filepath.Join(workDir, "local.txt"), []byte("local\n"), 0o600)
	runGit(workDir, "add", "local.txt")
	runGit(workDir, "commit", "-m", "local-c")

	for _, engine := range []string{"system", "builtin"} {
		t.Run(engine, func(t *testing.T) {
			ins := New(gitclient.NewClient(engine))
			res, err := ins.InspectChanges(context.Background(), "nbot-1", workDir, domain.InspectChangesRequest{})
			if err != nil {
				t.Fatalf("InspectChanges (%s): %v", engine, err)
			}
			if res.BehindCount != 2 || res.AheadCount != 1 || res.TrackingRemote != "hub-internal/main" {
				t.Fatalf("expected behind=2 ahead=1 tracking=hub-internal/main (%s), got %+v", engine, res)
			}
		})
	}
}

func TestInspectorRejectsUNCNetworkPathsWith400(t *testing.T) {
	ins := New(gitclient.NewClient("builtin"))
	ctx := context.Background()
	validDir := t.TempDir()

	uncCases := []string{
		`\\evil.com\share`,
		`//10.0.0.1/c$`,
		`%5C%5Cevil%5Cs`,
		`\\?\UNC\evil\share`,
	}
	for _, unc := range uncCases {
		// UNC as workingDir
		_, err := ins.ReadFile(ctx, "nbot-1", unc, "a.txt", 0, 0)
		var appErr *domain.AppError
		if !errors.As(err, &appErr) || appErr.Status != 400 || appErr.Code != domain.ErrValidation {
			t.Fatalf("expected 400 VALIDATION_ERROR for UNC workingDir %q, got %v", unc, err)
		}
		// UNC as relPath
		_, err = ins.ReadFile(ctx, "nbot-1", validDir, unc, 0, 0)
		if !errors.As(err, &appErr) || appErr.Status != 400 || appErr.Code != domain.ErrValidation {
			t.Fatalf("expected 400 VALIDATION_ERROR for UNC relPath %q, got %v", unc, err)
		}
		_, err = ins.GrepFiles(ctx, "nbot-1", validDir, "hello", unc, 10)
		if !errors.As(err, &appErr) || appErr.Status != 400 || appErr.Code != domain.ErrValidation {
			t.Fatalf("expected 400 VALIDATION_ERROR for UNC grep path %q, got %v", unc, err)
		}
	}
}
