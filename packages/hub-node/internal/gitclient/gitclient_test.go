package gitclient

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
)

// startSmartGitHTTPServer starts an in-process Git Smart HTTP server backed by a temporary bare repo
// using `git upload-pack` / `git receive-pack --stateless-rpc`, capturing Authorization headers.
func startSmartGitHTTPServer(t *testing.T, expectedToken string) (*httptest.Server, string, *[]string, *sync.Mutex) {
	t.Helper()
	bareDir := filepath.Join(t.TempDir(), "demo.git")
	if out, err := exec.Command("git", "init", "--bare", bareDir).CombinedOutput(); err != nil {
		t.Fatalf("git init --bare: %v (%s)", err, string(out))
	}

	var mu sync.Mutex
	var seenAuth []string

	checkAuth := func(r *http.Request) bool {
		hdr := r.Header.Get("Authorization")
		mu.Lock()
		seenAuth = append(seenAuth, hdr)
		mu.Unlock()
		if expectedToken == "" {
			return true
		}
		if hdr == "Bearer "+expectedToken {
			return true
		}
		if strings.HasPrefix(hdr, "Basic ") {
			decoded, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(hdr, "Basic "))
			if err == nil {
				parts := strings.SplitN(string(decoded), ":", 2)
				if len(parts) == 2 && parts[1] == expectedToken {
					return true
				}
			}
		}
		return false
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !checkAuth(r) {
			w.Header().Set("WWW-Authenticate", `Basic realm="Hub-Bot Git"`)
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}

		switch {
		case strings.HasSuffix(r.URL.Path, "/info/refs"):
			service := r.URL.Query().Get("service")
			var subcmd string
			switch service {
			case "git-upload-pack":
				subcmd = "upload-pack"
			case "git-receive-pack":
				subcmd = "receive-pack"
			default:
				http.Error(w, "bad service", http.StatusBadRequest)
				return
			}
			cmd := exec.CommandContext(r.Context(), "git", subcmd, "--stateless-rpc", "--advertise-refs", bareDir)
			out, err := cmd.Output()
			if err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
			w.Header().Set("Content-Type", fmt.Sprintf("application/x-%s-advertisement", service))
			headerLine := fmt.Sprintf("# service=%s\n", service)
			pkt := fmt.Sprintf("%04x%s0000", len(headerLine)+4, headerLine)
			_, _ = w.Write([]byte(pkt))
			_, _ = w.Write(out)

		case strings.HasSuffix(r.URL.Path, "/git-upload-pack") || strings.HasSuffix(r.URL.Path, "/git-receive-pack"):
			service := "git-upload-pack"
			subcmd := "upload-pack"
			if strings.HasSuffix(r.URL.Path, "/git-receive-pack") {
				service = "git-receive-pack"
				subcmd = "receive-pack"
			}
			var bodyReader io.Reader = r.Body
			if strings.EqualFold(r.Header.Get("Content-Encoding"), "gzip") {
				gz, err := gzip.NewReader(r.Body)
				if err != nil {
					http.Error(w, err.Error(), http.StatusBadRequest)
					return
				}
				defer gz.Close()
				bodyReader = gz
			}
			body, err := io.ReadAll(bodyReader)
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			cmd := exec.CommandContext(r.Context(), "git", subcmd, "--stateless-rpc", bareDir)
			cmd.Stdin = bytes.NewReader(body)
			var stdout, stderr bytes.Buffer
			cmd.Stdout = &stdout
			cmd.Stderr = &stderr
			if err := cmd.Run(); err != nil {
				http.Error(w, stderr.String(), http.StatusInternalServerError)
				return
			}
			w.Header().Set("Content-Type", fmt.Sprintf("application/x-%s-result", service))
			_, _ = w.Write(stdout.Bytes())

		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return srv, bareDir, &seenAuth, &mu
}

func TestDualEnginePushAndFetchLoopSecurityAndOriginIsolation(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("system git not installed")
	}

	const nodeToken = "hn_test_secret_token_9876543210"

	for _, engineMode := range []string{"system", "builtin"} {
		t.Run(engineMode, func(t *testing.T) {
			srv, bareDir, seenAuth, authMu := startSmartGitHTTPServer(t, nodeToken)
			hubWSURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws/node"
			auth := AuthContext{HubURL: hubWSURL, NodeToken: nodeToken}

			client := NewClient(engineMode)
			if client.EngineInfo().Mode != engineMode {
				t.Fatalf("expected mode=%s, got %+v", engineMode, client.EngineInfo())
			}

			// Prepare a local working directory that ALREADY has a user "origin" remote.
			workDir := t.TempDir()
			if out, err := exec.Command("git", "-C", workDir, "init").CombinedOutput(); err != nil {
				t.Fatalf("git init: %v %s", err, string(out))
			}
			if out, err := exec.Command("git", "-C", workDir, "remote", "add", "origin", "https://github.com/example/user-repo.git").CombinedOutput(); err != nil {
				t.Fatalf("add origin: %v %s", err, string(out))
			}

			// Write normal file + sensitive files + >5MB oversized binary file
			if err := os.WriteFile(filepath.Join(workDir, "main.go"), []byte("package main\nfunc main() {}\n"), 0o600); err != nil {
				t.Fatalf("write main.go: %v", err)
			}
			if err := os.WriteFile(filepath.Join(workDir, ".env"), []byte("SECRET=123\n"), 0o600); err != nil {
				t.Fatalf("write .env: %v", err)
			}
			if err := os.WriteFile(filepath.Join(workDir, "prod.key"), []byte("PRIVATE KEY"), 0o600); err != nil {
				t.Fatalf("write prod.key: %v", err)
			}
			bigData := bytes.Repeat([]byte("A"), MaxCommitFileBytes+1024)
			if err := os.WriteFile(filepath.Join(workDir, "huge.bin"), bigData, 0o600); err != nil {
				t.Fatalf("write huge.bin: %v", err)
			}

			ctx := context.Background()

			// 1. Reject non-bot/* branches
			for _, badBranch := range []string{"main", "master", "feature/foo", "bot/../main", "bot/a..b"} {
				_, err := client.PushBranch(ctx, workDir, "nbot-1", domain.GitPushBranchRequest{
					RepoURL: "/git/ws-default/demo.git",
					Branch:  badBranch,
				}, auth)
				var appErr *domain.AppError
				if !errors.As(err, &appErr) || appErr.Code != domain.ErrValidation {
					t.Fatalf("expected VALIDATION_ERROR for branch %q, got %v", badBranch, err)
				}
			}

			// 2. Push valid bot/* branch via relative /git/... URL
			pushRes, err := client.PushBranch(ctx, workDir, "nbot-1", domain.GitPushBranchRequest{
				RepoURL:       "/git/ws-default/demo.git",
				CommitMessage: "test commit from " + engineMode,
			}, auth)
			if err != nil {
				t.Fatalf("PushBranch (%s) failed: %v", engineMode, err)
			}
			if !pushRes.Pushed || pushRes.Engine != engineMode || pushRes.RemoteName != DefaultRemoteName || pushRes.Branch != "bot/nbot-1" {
				t.Fatalf("unexpected push result: %+v", pushRes)
			}
			if pushRes.FilesCommitted != 1 || pushRes.CommitHash == "" {
				t.Fatalf("expected exactly 1 file committed, got %+v", pushRes)
			}
			if len(pushRes.SkippedFiles) != 3 {
				t.Fatalf("expected 3 skipped files (.env, prod.key, huge.bin), got %v", pushRes.SkippedFiles)
			}

			// 3. Assert ZERO plaintext token in .git/config and origin untouched!
			cfgBytes, err := os.ReadFile(filepath.Join(workDir, ".git", "config"))
			if err != nil {
				t.Fatalf("read .git/config: %v", err)
			}
			cfgStr := string(cfgBytes)
			if strings.Contains(cfgStr, nodeToken) {
				t.Fatalf("nodeToken leaked into .git/config!\n%s", cfgStr)
			}
			if !strings.Contains(cfgStr, "https://github.com/example/user-repo.git") {
				t.Fatalf("existing origin remote was modified or removed!\n%s", cfgStr)
			}
			if !strings.Contains(cfgStr, `[remote "hub-internal"]`) {
				t.Fatalf("hub-internal remote missing from .git/config!\n%s", cfgStr)
			}

			// 4. Verify bare repo actually received refs/heads/bot/nbot-1 and does NOT contain .env/prod.key/huge.bin
			treeOut, err := exec.Command("git", "--git-dir", bareDir, "ls-tree", "-r", "--name-only", "refs/heads/bot/nbot-1").CombinedOutput()
			if err != nil {
				t.Fatalf("ls-tree bare repo: %v (%s)", err, string(treeOut))
			}
			treeStr := strings.TrimSpace(string(treeOut))
			if treeStr != "main.go" {
				t.Fatalf("expected only main.go in pushed branch, got:\n%s", treeStr)
			}

			// 5. Fetch/Sync into a brand-new second directory using the same engine
			peerDir := t.TempDir()
			syncRes, err := client.Sync(ctx, peerDir, domain.GitSyncRequest{
				RepoURL: "/git/ws-default/demo.git",
				Branch:  "bot/nbot-1",
			}, auth)
			if err != nil {
				t.Fatalf("Sync (%s) failed: %v", engineMode, err)
			}
			if !syncRes.Synced || syncRes.Engine != engineMode || syncRes.HeadCommit != pushRes.CommitHash {
				t.Fatalf("unexpected sync result: %+v (want commit %s)", syncRes, pushRes.CommitHash)
			}
			fetchedMain, err := os.ReadFile(filepath.Join(peerDir, "main.go"))
			if err != nil || !strings.Contains(string(fetchedMain), "func main()") {
				t.Fatalf("expected fetched main.go in peerDir, err=%v content=%q", err, string(fetchedMain))
			}

			// 6. Verify same-origin protection: auth headers WERE sent to hub server
			authMu.Lock()
			hubAuthCount := len(*seenAuth)
			authMu.Unlock()
			if hubAuthCount == 0 {
				t.Fatal("expected auth header on same-origin hub git requests")
			}

			// 7. Third-party origin MUST NOT receive hn_* nodeToken!
			thirdPartySrv, _, thirdAuth, thirdMu := startSmartGitHTTPServer(t, "")
			thirdDir := t.TempDir()
			_, err = client.Sync(ctx, thirdDir, domain.GitSyncRequest{
				RepoURL: thirdPartySrv.URL + "/git/other/repo.git",
			}, auth)
			if err != nil {
				t.Fatalf("Sync to open third-party server failed: %v", err)
			}
			thirdMu.Lock()
			for _, hdr := range *thirdAuth {
				if hdr != "" {
					thirdMu.Unlock()
					t.Fatalf("nodeToken leaked to third-party host! header=%q", hdr)
				}
			}
			thirdMu.Unlock()
		})
	}
}

func TestDetectEngineEnvOverrides(t *testing.T) {
	t.Setenv("HUB_NODE_GIT_ENGINE", "builtin")
	info := DetectEngine()
	if info.Mode != "builtin" {
		t.Fatalf("expected builtin mode, got %+v", info)
	}

	t.Setenv("HUB_NODE_GIT_ENGINE", "auto")
	autoInfo := DetectEngine()
	if autoInfo.Mode != "system" && autoInfo.Mode != "builtin" {
		t.Fatalf("unexpected auto mode: %+v", autoInfo)
	}
}

func TestResolveRepoURLSameOriginRules(t *testing.T) {
	u, same, err := ResolveRepoURL("/git/ws-default/app.git", "ws://127.0.0.1:9900/ws/node")
	if err != nil || !same || u != "http://127.0.0.1:9900/git/ws-default/app.git" {
		t.Fatalf("unexpected relative resolve: u=%q same=%v err=%v", u, same, err)
	}

	u2, same2, err := ResolveRepoURL("https://evil.example.com/repo.git", "wss://hub.example.com/ws/node")
	if err != nil || same2 || u2 != "https://evil.example.com/repo.git" {
		t.Fatalf("expected third-party sameOrigin=false: u=%q same=%v err=%v", u2, same2, err)
	}

	u3, same3, err := ResolveRepoURL("https://user:pass@hub.example.com:443/git/a/b.git", "wss://hub.example.com/ws/node")
	if err != nil || !same3 || strings.Contains(u3, "pass") {
		t.Fatalf("expected sameOrigin=true and credentials stripped: u=%q same=%v err=%v", u3, same3, err)
	}
}
