package doctor

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
)

func TestSanitizeTextScrubsAllSecretPatterns(t *testing.T) {
	const (
		hnTok     = "hn_live_9876543210abcdef"
		dtkTok    = "dtk_secret_1122334455"
		bearerTok = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"
		apiTok    = "myApiSecretTokenValue99"
		localSec  = "aabbccddeeff00112233445566778899"
	)

	raw := "failed connecting wss://alice:superpass@127.0.0.1:9900/ws/node " +
		"Authorization: Bearer " + bearerTok + " " +
		"token=" + hnTok + " apiToken=" + apiTok + " " +
		"key=" + dtkTok + " raw=" + localSec

	sanitized := SanitizeText(raw, apiTok, localSec)
	for _, secret := range []string{hnTok, dtkTok, bearerTok, apiTok, localSec, "superpass"} {
		if strings.Contains(sanitized, secret) {
			t.Fatalf("SanitizeText leaked secret %q in output %q", secret, sanitized)
		}
	}
	if !strings.Contains(sanitized, "[REDACTED]") {
		t.Fatalf("expected [REDACTED] placeholder in %q", sanitized)
	}

	// Non-secret boolean metadata flags must remain readable
	meta := SanitizeText("status=disabled, hasNodeToken=false, hasToken=true, localMcpSecretReady=true")
	if meta != "status=disabled, hasNodeToken=false, hasToken=true, localMcpSecretReady=true" {
		t.Fatalf("SanitizeText over-redacted safe boolean metadata: %q", meta)
	}
}

func TestRunAllFourChecksOK(t *testing.T) {
	repoDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(repoDir, ".git"), 0o700); err != nil {
		t.Fatalf("mkdir .git: %v", err)
	}
	gitCfg := "[core]\n\tautocrlf = false\n\tlongpaths = true\n"
	if err := os.WriteFile(filepath.Join(repoDir, ".git", "config"), []byte(gitCfg), 0o600); err != nil {
		t.Fatalf("write .git/config: %v", err)
	}

	report := Run(Input{
		NodeID:            "node-test-ok",
		Name:              "EDGE-WIN",
		Version:           "fca0d85",
		OS:                "windows",
		Arch:              "amd64",
		ListenAddr:        "127.0.0.1:9910",
		LocalMCPSecretSet: true,
		Uplink: domain.HubUplinkView{
			Enabled:         true,
			HubURL:          "ws://127.0.0.1:9900/ws/node",
			HasNodeToken:    true,
			Status:          domain.UplinkStatusConnected,
			LastConnectedAt: "2026-12-26T10:00:00Z",
			LastPongAt:      "2026-12-26T10:00:15Z",
			DroppedFrames:   0,
		},
		GitEngine: domain.GitEngineInfo{
			Mode:            "system",
			SystemAvailable: true,
			Version:         "git version 2.47.0",
		},
		DetectedFrameworks: []domain.DetectedFramework{
			{ID: domain.FrameworkAntigravity, Available: true, ResolvedPath: "/usr/local/bin/agy"},
		},
		Bots: []domain.NodeBotView{
			{
				Bot: domain.NodeBotRecord{
					ID:         "nbot-1",
					Name:       "Worker1",
					Framework:  domain.FrameworkAntigravity,
					WorkingDir: repoDir,
				},
			},
		},
	})

	if report.Summary.Status != domain.DoctorStatusOK || report.Summary.OK != 4 || report.Summary.Warn != 0 || report.Summary.Error != 0 {
		t.Fatalf("expected all 4 checks OK, got summary=%+v checks=%+v", report.Summary, report.Checks)
	}

	wantIDs := []string{"uplink", "mcp_tunnel", "git_engine", "acp_frameworks"}
	if len(report.Checks) != len(wantIDs) {
		t.Fatalf("expected %d checks, got %d", len(wantIDs), len(report.Checks))
	}
	for i, id := range wantIDs {
		if report.Checks[i].ID != id {
			t.Fatalf("check[%d].ID = %q, want %q", i, report.Checks[i].ID, id)
		}
	}
}

func TestRunDetectsGitConfigTokenLeakMissingFlagsAndUNCDirAndNeverLeaksSecrets(t *testing.T) {
	const (
		leakedHnToken  = "hn_leak_token_do_not_expose_9999"
		bearerSecret   = "BearerVerySecretToken123456"
		apiSecret      = "apiSecretValueMustBeRedacted888"
		localMcpSecret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	)

	// Repo with plaintext hn_* in .git/config -> git_engine must be ERROR
	leakRepo := t.TempDir()
	_ = os.MkdirAll(filepath.Join(leakRepo, ".git"), 0o700)
	_ = os.WriteFile(filepath.Join(leakRepo, ".git", "config"), []byte(
		"[remote \"hub-internal\"]\n\turl = http://x-token:"+leakedHnToken+"@127.0.0.1:9900/git/ws/repo.git\n",
	), 0o600)

	report := Run(Input{
		NodeID:            "node-leak-test",
		Name:              "Node-" + leakedHnToken,
		Version:           "dev",
		OS:                "windows",
		Arch:              "amd64",
		ListenAddr:        "127.0.0.1:9910",
		LocalMCPSecretSet: true,
		Uplink: domain.HubUplinkView{
			Enabled:      true,
			HubURL:       "ws://user:" + apiSecret + "@127.0.0.1:9900/ws/node",
			HasNodeToken: true,
			Status:       domain.UplinkStatusError,
			LastError:    "dial failed Authorization: Bearer " + bearerSecret + " token=" + leakedHnToken + " local=" + localMcpSecret,
		},
		GitEngine: domain.GitEngineInfo{Mode: "builtin", Version: "go-git/v5"},
		Bots: []domain.NodeBotView{
			{Bot: domain.NodeBotRecord{ID: "b1", Name: "LeakBot", WorkingDir: leakRepo}},
			{Bot: domain.NodeBotRecord{ID: "b2", Name: "UNCBot", WorkingDir: `\\evil-server\share\proj`}},
		},
		KnownSecrets: []string{leakedHnToken, bearerSecret, apiSecret, localMcpSecret},
	})

	if report.Summary.Status != domain.DoctorStatusError || report.Summary.Error < 3 {
		t.Fatalf("expected error summary for uplink + git_engine + acp_frameworks, got %+v", report.Summary)
	}

	byID := make(map[string]domain.DoctorCheckItem, len(report.Checks))
	for _, c := range report.Checks {
		byID[c.ID] = c
	}
	if byID["uplink"].Status != domain.DoctorStatusError {
		t.Fatalf("expected uplink error, got %+v", byID["uplink"])
	}
	if byID["git_engine"].Status != domain.DoctorStatusError {
		t.Fatalf("expected git_engine error on plaintext hn_* in .git/config, got %+v", byID["git_engine"])
	}
	if byID["acp_frameworks"].Status != domain.DoctorStatusError {
		t.Fatalf("expected acp_frameworks error on UNC workingDir, got %+v", byID["acp_frameworks"])
	}

	rawJSON, err := json.Marshal(report)
	if err != nil {
		t.Fatalf("marshal report: %v", err)
	}
	human := FormatHumanReport(report)
	combined := string(rawJSON) + "\n" + human
	for _, secret := range []string{leakedHnToken, bearerSecret, apiSecret, localMcpSecret} {
		if strings.Contains(combined, secret) {
			t.Fatalf("doctor report leaked plaintext secret %q!\n%s", secret, combined)
		}
	}
}

func TestRunWarnsMissingRepoLocalGitConfigOnWindowsAndOfflineCLI(t *testing.T) {
	repoDir := t.TempDir()
	_ = os.MkdirAll(filepath.Join(repoDir, ".git"), 0o700)
	_ = os.WriteFile(filepath.Join(repoDir, ".git", "config"), []byte("[core]\n\trepositoryformatversion = 0\n"), 0o600)

	report := Run(Input{
		NodeID:     "node-offline",
		Name:       "WinBox",
		Version:    "dev",
		OS:         "windows",
		Arch:       "amd64",
		OfflineCLI: true,
		Uplink: domain.HubUplinkView{
			Enabled:      true,
			HubURL:       "ws://192.168.1.10:9900/ws/node",
			HasNodeToken: true,
			Status:       domain.UplinkStatusDisabled,
		},
		GitEngine: domain.GitEngineInfo{Mode: "builtin", Version: "go-git/v5"},
		DetectedFrameworks: []domain.DetectedFramework{
			{ID: domain.FrameworkAntigravity, Available: true},
		},
		Bots: []domain.NodeBotView{
			{Bot: domain.NodeBotRecord{ID: "b1", Name: "RepoBot", WorkingDir: repoDir}},
		},
	})

	if report.Summary.Error != 0 || report.Summary.Status != domain.DoctorStatusWarn {
		t.Fatalf("expected warn (zero error) in offline CLI mode with missing git flags, got %+v", report.Summary)
	}
	byID := make(map[string]domain.DoctorCheckItem, len(report.Checks))
	for _, c := range report.Checks {
		byID[c.ID] = c
	}
	if byID["git_engine"].Status != domain.DoctorStatusWarn || !strings.Contains(byID["git_engine"].Detail, "core.autocrlf=false") || !strings.Contains(byID["git_engine"].Detail, "core.longpaths=true") {
		t.Fatalf("expected git_engine warn about autocrlf & longpaths, got %+v", byID["git_engine"])
	}
	if byID["uplink"].Status != domain.DoctorStatusWarn || byID["mcp_tunnel"].Status != domain.DoctorStatusWarn {
		t.Fatalf("expected uplink & mcp_tunnel warn in offline CLI mode, got uplink=%+v mcp=%+v", byID["uplink"], byID["mcp_tunnel"])
	}
}
