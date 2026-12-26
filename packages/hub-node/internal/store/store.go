package store

import (
	"bufio"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"

	"gopkg.in/yaml.v3"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
)

// Store manages atomic persistence under <dataDir> (default ~/.hub-node).
// Layout:
//   <dataDir>/node.yaml           (0600)
//   <dataDir>/hub-node.log        (0600)
//   <dataDir>/bots/<id>/bot.json  (0600)
//   <dataDir>/bots/<id>/messages.jsonl (0600)
type Store struct {
	dataDir string
	mu      sync.RWMutex
}

// ResolveDataDir resolves data directory from explicit flag > HUB_NODE_DIR > ~/.hub-node.
func ResolveDataDir(explicit string) (string, error) {
	if trimmed := strings.TrimSpace(explicit); trimmed != "" {
		return expandHome(trimmed)
	}
	if envDir := strings.TrimSpace(os.Getenv("HUB_NODE_DIR")); envDir != "" {
		return expandHome(envDir)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("resolve user home dir: %w", err)
	}
	return filepath.Join(home, ".hub-node"), nil
}

func expandHome(raw string) (string, error) {
	if raw == "~" {
		return os.UserHomeDir()
	}
	if strings.HasPrefix(raw, "~/") {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		return filepath.Join(home, raw[2:]), nil
	}
	return filepath.Abs(raw)
}

// Open initializes the store directory with 0700 permissions and ensures node.yaml exists.
func Open(dataDir string) (*Store, error) {
	resolved, err := ResolveDataDir(dataDir)
	if err != nil {
		return nil, err
	}
	if err := EnsurePrivateDir(resolved); err != nil {
		return nil, err
	}
	if err := EnsurePrivateDir(filepath.Join(resolved, "bots")); err != nil {
		return nil, err
	}
	s := &Store{dataDir: resolved}
	if _, err := s.LoadOrInitNodeConfig(); err != nil {
		return nil, err
	}
	return s, nil
}

// OpenReadOnly resolves the data directory without creating directories or writing node.yaml.
func OpenReadOnly(dataDir string) (*Store, error) {
	resolved, err := ResolveDataDir(dataDir)
	if err != nil {
		return nil, err
	}
	return &Store{dataDir: resolved}, nil
}

func (s *Store) DataDir() string {
	return s.dataDir
}

func (s *Store) LogFilePath() string {
	return filepath.Join(s.dataDir, "hub-node.log")
}

func (s *Store) nodeConfigPath() string {
	return filepath.Join(s.dataDir, "node.yaml")
}

func (s *Store) botsDir() string {
	return filepath.Join(s.dataDir, "bots")
}

func (s *Store) botDir(botID string) (string, error) {
	if err := validateBotID(botID); err != nil {
		return "", err
	}
	return filepath.Join(s.botsDir(), botID), nil
}

func validateBotID(id string) error {
	if id == "" || strings.ContainsAny(id, `/\`) || strings.Contains(id, "..") {
		return domain.ValidationError("invalid bot id", map[string]any{"field": "id"})
	}
	return nil
}

// LoadOrInitNodeConfig reads node.yaml or initializes a default config with generated nodeId.
func (s *Store) LoadOrInitNodeConfig() (domain.NodeConfig, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	p := s.nodeConfigPath()
	raw, err := os.ReadFile(p)
	if err == nil {
		var cfg domain.NodeConfig
		if uErr := yaml.Unmarshal(raw, &cfg); uErr != nil {
			return domain.NodeConfig{}, fmt.Errorf("parse node.yaml: %w", uErr)
		}
		dirty := false
		if strings.TrimSpace(cfg.NodeID) == "" {
			cfg.NodeID = NewID("node")
			dirty = true
		}
		if strings.TrimSpace(cfg.Name) == "" {
			host, _ := os.Hostname()
			if host == "" {
				host = "hub-node"
			}
			cfg.Name = host
			dirty = true
		}
		if dirty {
			if err := s.writeNodeConfigLocked(cfg); err != nil {
				return domain.NodeConfig{}, err
			}
		}
		return cfg, nil
	}
	if !os.IsNotExist(err) {
		return domain.NodeConfig{}, fmt.Errorf("read node.yaml: %w", err)
	}

	host, _ := os.Hostname()
	if host == "" {
		host = "hub-node"
	}
	cfg := domain.NodeConfig{
		NodeID: NewID("node"),
		Name:   host,
	}
	if err := s.writeNodeConfigLocked(cfg); err != nil {
		return domain.NodeConfig{}, err
	}
	return cfg, nil
}

func (s *Store) LoadNodeConfig() (domain.NodeConfig, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	raw, err := os.ReadFile(s.nodeConfigPath())
	if err != nil {
		return domain.NodeConfig{}, fmt.Errorf("read node.yaml: %w", err)
	}
	var cfg domain.NodeConfig
	if err := yaml.Unmarshal(raw, &cfg); err != nil {
		return domain.NodeConfig{}, fmt.Errorf("parse node.yaml: %w", err)
	}
	return cfg, nil
}

func (s *Store) SaveNodeConfig(cfg domain.NodeConfig) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.writeNodeConfigLocked(cfg)
}

func (s *Store) writeNodeConfigLocked(cfg domain.NodeConfig) error {
	out, err := yaml.Marshal(cfg)
	if err != nil {
		return fmt.Errorf("marshal node.yaml: %w", err)
	}
	return WriteFileAtomic(s.nodeConfigPath(), out)
}

// ListBots loads all persisted bots sorted by createdAt then id.
func (s *Store) ListBots() ([]domain.NodeBotRecord, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	entries, err := os.ReadDir(s.botsDir())
	if err != nil {
		if os.IsNotExist(err) {
			return []domain.NodeBotRecord{}, nil
		}
		return nil, fmt.Errorf("read bots dir: %w", err)
	}

	result := make([]domain.NodeBotRecord, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		botPath := filepath.Join(s.botsDir(), entry.Name(), "bot.json")
		raw, err := os.ReadFile(botPath)
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return nil, fmt.Errorf("read %s: %w", botPath, err)
		}
		var rec domain.NodeBotRecord
		if err := json.Unmarshal(raw, &rec); err != nil {
			return nil, fmt.Errorf("parse %s: %w", botPath, err)
		}
		result = append(result, rec)
	}
	sort.Slice(result, func(i, j int) bool {
		if result[i].CreatedAt == result[j].CreatedAt {
			return result[i].ID < result[j].ID
		}
		return result[i].CreatedAt < result[j].CreatedAt
	})
	return result, nil
}

// SaveBot atomically persists bots/<id>/bot.json with 0700/0600 permissions.
func (s *Store) SaveBot(rec domain.NodeBotRecord) error {
	dir, err := s.botDir(rec.ID)
	if err != nil {
		return err
	}
	data, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal bot record: %w", err)
	}
	data = append(data, '\n')

	s.mu.Lock()
	defer s.mu.Unlock()

	if err := EnsurePrivateDir(dir); err != nil {
		return err
	}
	return WriteFileAtomic(filepath.Join(dir, "bot.json"), data)
}

// DeleteBot removes bots/<id>/ completely.
func (s *Store) DeleteBot(botID string) error {
	dir, err := s.botDir(botID)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := os.RemoveAll(dir); err != nil {
		return fmt.Errorf("remove bot dir %s: %w", botID, err)
	}
	return nil
}

// AppendMessage appends a message to bots/<id>/messages.jsonl (0600).
func (s *Store) AppendMessage(botID string, msg domain.NodeChatMessage) error {
	dir, err := s.botDir(botID)
	if err != nil {
		return err
	}
	line, err := json.Marshal(msg)
	if err != nil {
		return fmt.Errorf("marshal chat message: %w", err)
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if err := EnsurePrivateDir(dir); err != nil {
		return err
	}
	return AppendFileLine(filepath.Join(dir, "messages.jsonl"), line)
}

// ReadMessages returns up to the last `limit` messages for a bot (never returns nil slice).
func (s *Store) ReadMessages(botID string, limit int) ([]domain.NodeChatMessage, error) {
	dir, err := s.botDir(botID)
	if err != nil {
		return nil, err
	}
	if limit <= 0 {
		limit = 100
	}
	if limit > 1000 {
		limit = 1000
	}

	s.mu.RLock()
	defer s.mu.RUnlock()

	msgPath := filepath.Join(dir, "messages.jsonl")
	f, err := os.Open(msgPath)
	if err != nil {
		if os.IsNotExist(err) {
			return []domain.NodeChatMessage{}, nil
		}
		return nil, fmt.Errorf("open messages.jsonl: %w", err)
	}
	defer f.Close()

	all := make([]domain.NodeChatMessage, 0, limit)
	reader := bufio.NewReaderSize(f, 64*1024)
	for {
		line, readErr := reader.ReadBytes('\n')
		trimmed := strings.TrimSpace(string(line))
		if trimmed != "" {
			var msg domain.NodeChatMessage
			if jErr := json.Unmarshal([]byte(trimmed), &msg); jErr == nil {
				all = append(all, msg)
			}
		}
		if readErr != nil {
			break
		}
	}
	if len(all) > limit {
		all = all[len(all)-limit:]
	}
	return all, nil
}

// NewID generates a random prefix-hex identifier (e.g. "nbot-a1b2c3d4e5f6").
func NewID(prefix string) string {
	var buf [6]byte
	_, _ = rand.Read(buf[:])
	return fmt.Sprintf("%s-%s", prefix, hex.EncodeToString(buf[:]))
}
