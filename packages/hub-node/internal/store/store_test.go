package store

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
)

func TestStoreAtomicWritePermissionsAndSymlinkGuard(t *testing.T) {
	dir := t.TempDir()
	st, err := Open(dir)
	if err != nil {
		t.Fatalf("Open failed: %v", err)
	}

	if runtime.GOOS != "windows" {
		dirInfo, err := os.Stat(dir)
		if err != nil {
			t.Fatalf("stat dir: %v", err)
		}
		if perm := dirInfo.Mode().Perm(); perm != 0o700 {
			t.Fatalf("expected dir perm 0700, got %o", perm)
		}

		cfgInfo, err := os.Stat(filepath.Join(dir, "node.yaml"))
		if err != nil {
			t.Fatalf("stat node.yaml: %v", err)
		}
		if perm := cfgInfo.Mode().Perm(); perm != 0o600 {
			t.Fatalf("expected node.yaml perm 0600, got %o", perm)
		}
	}

	// Refuse symlink overwrite
	target := filepath.Join(dir, "real.txt")
	if err := os.WriteFile(target, []byte("original"), 0o600); err != nil {
		t.Fatalf("write target: %v", err)
	}
	link := filepath.Join(dir, "evil-link.txt")
	if err := os.Symlink(target, link); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	if err := WriteFileAtomic(link, []byte("overwritten")); err == nil {
		t.Fatal("expected WriteFileAtomic to reject symlink target")
	}
	got, _ := os.ReadFile(target)
	if string(got) != "original" {
		t.Fatalf("symlink target was modified: %q", string(got))
	}

	// Save and reload node config with secret token
	cfg, err := st.LoadNodeConfig()
	if err != nil {
		t.Fatalf("LoadNodeConfig: %v", err)
	}
	cfg.Name = "edge-mac-01"
	cfg.HubUplink = domain.HubUplinkConfig{
		Enabled:   true,
		HubURL:    "wss://hub.example.com/ws/node",
		NodeToken: "hn_supersecretvalue999",
	}
	if err := st.SaveNodeConfig(cfg); err != nil {
		t.Fatalf("SaveNodeConfig: %v", err)
	}
	reloaded, err := st.LoadNodeConfig()
	if err != nil {
		t.Fatalf("reload node config: %v", err)
	}
	if reloaded.Name != "edge-mac-01" || reloaded.HubUplink.NodeToken != "hn_supersecretvalue999" {
		t.Fatalf("unexpected reloaded config: %+v", reloaded)
	}
	if masked := domain.MaskToken(reloaded.HubUplink.NodeToken); masked != "hn_***" {
		t.Fatalf("expected masked token hn_***, got %q", masked)
	}
}

func TestStoreBotsAndMessagesPersistence(t *testing.T) {
	dir := t.TempDir()
	st, err := Open(dir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}

	workDir := t.TempDir()
	rec := domain.NodeBotRecord{
		ID:         NewID("nbot"),
		Name:       "Alpha",
		Framework:  domain.FrameworkCustom,
		Command:    "/bin/echo",
		WorkingDir: workDir,
		Enabled:    true,
		CreatedAt:  "2026-12-26T00:00:01Z",
		UpdatedAt:  "2026-12-26T00:00:01Z",
	}
	if err := st.SaveBot(rec); err != nil {
		t.Fatalf("SaveBot: %v", err)
	}

	bots, err := st.ListBots()
	if err != nil {
		t.Fatalf("ListBots: %v", err)
	}
	if len(bots) != 1 || bots[0].ID != rec.ID {
		t.Fatalf("unexpected bots list: %+v", bots)
	}

	for i := 0; i < 5; i++ {
		if err := st.AppendMessage(rec.ID, domain.NodeChatMessage{
			ID:     NewID("msg"),
			BotID:  rec.ID,
			Role:   "user",
			Text:   "hello",
			Status: "done",
			TS:     "2026-12-26T00:00:02Z",
		}); err != nil {
			t.Fatalf("AppendMessage: %v", err)
		}
	}

	if runtime.GOOS != "windows" {
		msgInfo, err := os.Stat(filepath.Join(dir, "bots", rec.ID, "messages.jsonl"))
		if err != nil {
			t.Fatalf("stat messages.jsonl: %v", err)
		}
		if perm := msgInfo.Mode().Perm(); perm != 0o600 {
			t.Fatalf("expected messages.jsonl perm 0600, got %o", perm)
		}
	}

	msgs, err := st.ReadMessages(rec.ID, 3)
	if err != nil {
		t.Fatalf("ReadMessages: %v", err)
	}
	if len(msgs) != 3 {
		t.Fatalf("expected 3 messages with limit=3, got %d", len(msgs))
	}

	if err := st.DeleteBot(rec.ID); err != nil {
		t.Fatalf("DeleteBot: %v", err)
	}
	bots, err = st.ListBots()
	if err != nil {
		t.Fatalf("ListBots after delete: %v", err)
	}
	if len(bots) != 0 {
		t.Fatalf("expected 0 bots after delete, got %d", len(bots))
	}
}
