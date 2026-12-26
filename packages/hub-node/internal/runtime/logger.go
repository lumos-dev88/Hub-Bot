package runtime

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/store"
)

const defaultRingCapacity = 500

var secretPatterns = []*regexp.Regexp{
	regexp.MustCompile(`(?i)(authorization["']?\s*[:=]\s*["']?bearer\s+)[^\s"',;]+`),
	regexp.MustCompile(`(?i)\b(bearer\s+)[A-Za-z0-9._\-]{8,}`),
	regexp.MustCompile(`(?i)((?:nodeToken|apiToken|token|secret|password|appSecret|clientSecret)["']?\s*[:=]\s*["']?)[^\s"',;}]+`),
	regexp.MustCompile(`\b(hn_[A-Za-z0-9._\-]{4,})\b`),
	regexp.MustCompile(`\b(dtk_[A-Za-z0-9._\-]{4,})\b`),
}

// RedactSensitive strips common bearer/token/secret strings from log output.
func RedactSensitive(msg string) string {
	out := msg
	for i, re := range secretPatterns {
		if i < 3 {
			out = re.ReplaceAllString(out, "${1}[REDACTED]")
		} else {
			out = re.ReplaceAllString(out, "[REDACTED]")
		}
	}
	return out
}

// Logger provides structured JSONL logging to a 0600 file, an in-memory ring buffer,
// optional stderr output, and realtime fan-out subscribers.
type Logger struct {
	mu          sync.RWMutex
	ring        []domain.NodeLogEntry
	capacity    int
	minLevel    domain.LogLevel
	filePath    string
	stderr      io.Writer
	seq         atomic.Uint64
	subscribers map[uint64]func(domain.NodeLogEntry)
	nextSubID   uint64
}

type LoggerOptions struct {
	FilePath string
	MinLevel domain.LogLevel
	Capacity int
	Stderr   io.Writer
}

func NewLogger(opts LoggerOptions) *Logger {
	capSize := opts.Capacity
	if capSize <= 0 {
		capSize = defaultRingCapacity
	}
	minLevel := opts.MinLevel
	if minLevel == "" {
		minLevel = domain.LogInfo
	}
	return &Logger{
		ring:        make([]domain.NodeLogEntry, 0, capSize),
		capacity:    capSize,
		minLevel:    minLevel,
		filePath:    opts.FilePath,
		stderr:      opts.Stderr,
		subscribers: make(map[uint64]func(domain.NodeLogEntry)),
	}
}

func levelRank(l domain.LogLevel) int {
	switch l {
	case domain.LogDebug:
		return 0
	case domain.LogInfo:
		return 1
	case domain.LogWarn:
		return 2
	case domain.LogError:
		return 3
	default:
		return 1
	}
}

func (l *Logger) Log(level domain.LogLevel, module, botID, message string) domain.NodeLogEntry {
	entry := domain.NodeLogEntry{
		ID:      fmt.Sprintf("log-%d-%d", time.Now().UnixMilli(), l.seq.Add(1)),
		TS:      time.Now().UTC().Format(time.RFC3339Nano),
		Level:   level,
		Module:  module,
		BotID:   botID,
		Message: RedactSensitive(strings.TrimSpace(message)),
	}
	if levelRank(level) < levelRank(l.minLevel) {
		return entry
	}

	l.mu.Lock()
	if len(l.ring) >= l.capacity {
		copy(l.ring, l.ring[1:])
		l.ring[len(l.ring)-1] = entry
	} else {
		l.ring = append(l.ring, entry)
	}
	subs := make([]func(domain.NodeLogEntry), 0, len(l.subscribers))
	for _, fn := range l.subscribers {
		subs = append(subs, fn)
	}
	filePath := l.filePath
	stderr := l.stderr
	l.mu.Unlock()

	if line, err := json.Marshal(entry); err == nil {
		if filePath != "" {
			_ = store.AppendFileLine(filePath, line)
		}
		if stderr != nil {
			if botID != "" {
				_, _ = fmt.Fprintf(stderr, "%s [%s] [%s] [%s] %s\n", entry.TS, strings.ToUpper(string(entry.Level)), entry.Module, entry.BotID, entry.Message)
			} else {
				_, _ = fmt.Fprintf(stderr, "%s [%s] [%s] %s\n", entry.TS, strings.ToUpper(string(entry.Level)), entry.Module, entry.Message)
			}
		}
	}

	for _, fn := range subs {
		fn(entry)
	}
	return entry
}

func (l *Logger) Debug(module, botID, msg string) { l.Log(domain.LogDebug, module, botID, msg) }
func (l *Logger) Info(module, botID, msg string)  { l.Log(domain.LogInfo, module, botID, msg) }
func (l *Logger) Warn(module, botID, msg string)  { l.Log(domain.LogWarn, module, botID, msg) }
func (l *Logger) Error(module, botID, msg string) { l.Log(domain.LogError, module, botID, msg) }

// Subscribe registers a listener invoked on each accepted log entry.
func (l *Logger) Subscribe(fn func(domain.NodeLogEntry)) func() {
	l.mu.Lock()
	l.nextSubID++
	id := l.nextSubID
	l.subscribers[id] = fn
	l.mu.Unlock()

	return func() {
		l.mu.Lock()
		delete(l.subscribers, id)
		l.mu.Unlock()
	}
}

// Query filters recent ring-buffer log entries by botID and level.
func (l *Logger) Query(limit int, botID string, level string) []domain.NodeLogEntry {
	if limit <= 0 {
		limit = 200
	}
	if limit > 1000 {
		limit = 1000
	}
	levelFilter := strings.ToLower(strings.TrimSpace(level))
	botFilter := strings.TrimSpace(botID)

	l.mu.RLock()
	snapshot := make([]domain.NodeLogEntry, len(l.ring))
	copy(snapshot, l.ring)
	l.mu.RUnlock()

	filtered := make([]domain.NodeLogEntry, 0, len(snapshot))
	for _, entry := range snapshot {
		if botFilter != "" && entry.BotID != botFilter {
			continue
		}
		if levelFilter != "" && strings.ToLower(string(entry.Level)) != levelFilter {
			continue
		}
		filtered = append(filtered, entry)
	}
	if len(filtered) > limit {
		filtered = filtered[len(filtered)-limit:]
	}
	return filtered
}

// DefaultStderr returns os.Stderr for daemon runtime usage.
func DefaultStderr() io.Writer {
	return os.Stderr
}
