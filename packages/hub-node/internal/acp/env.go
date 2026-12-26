package acp

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

// SealedEnvKeys are host IDE / parent agent session variables stripped before spawning child ACP processes.
var SealedEnvKeys = map[string]struct{}{
	"ANTIGRAVITY_CONVERSATION_ID":      {},
	"ANTIGRAVITY_ROOT_CONVERSATION_ID": {},
	"ANTIGRAVITY_TRAJECTORY_ID":        {},
	"ANTIGRAVITY_LS_ADDRESS":           {},
	"ANTIGRAVITY_CSRF_TOKEN":           {},
	"CLAUDECODE":                       {},
	"CLAUDE_CODE_SSE_PORT":             {},
}

// BuildUniversalPath merges existing PATH with common user CLI directories so launchd/systemd
// daemons can locate agy/opencode/bun/node without hardcoding machine paths.
func BuildUniversalPath(basePath string) string {
	sep := string(os.PathListSeparator)
	seen := make(map[string]struct{})
	var parts []string

	addList := func(raw string) {
		if raw == "" {
			return
		}
		for _, entry := range strings.Split(raw, sep) {
			trimmed := strings.TrimSpace(entry)
			if trimmed == "" {
				continue
			}
			if _, ok := seen[trimmed]; ok {
				continue
			}
			seen[trimmed] = struct{}{}
			parts = append(parts, trimmed)
		}
	}

	if basePath != "" {
		addList(basePath)
	} else {
		addList(os.Getenv("PATH"))
	}

	if runtime.GOOS != "windows" {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			addList(strings.Join([]string{
				filepath.Join(home, ".local", "bin"),
				filepath.Join(home, ".bun", "bin"),
				filepath.Join(home, "go", "bin"),
			}, sep))
		}
		addList(strings.Join([]string{
			"/opt/homebrew/bin",
			"/usr/local/bin",
			"/usr/bin",
			"/bin",
		}, sep))
	}

	return strings.Join(parts, sep)
}

// SealChildEnv strips parent IDE/agent session env vars, normalizes PATH, and applies extra overrides.
func SealChildEnv(extra map[string]string) []string {
	envMap := make(map[string]string)
	for _, entry := range os.Environ() {
		idx := strings.IndexByte(entry, '=')
		if idx <= 0 {
			continue
		}
		k := entry[:idx]
		v := entry[idx+1:]
		if _, sealed := SealedEnvKeys[k]; sealed {
			continue
		}
		envMap[k] = v
	}
	envMap["PATH"] = BuildUniversalPath(envMap["PATH"])
	for k, v := range extra {
		if _, sealed := SealedEnvKeys[k]; sealed {
			continue
		}
		envMap[k] = v
	}
	out := make([]string, 0, len(envMap))
	for k, v := range envMap {
		out = append(out, k+"="+v)
	}
	return out
}

// VerifyExecutable checks whether command resolves to an executable file (absolute/relative or via PATH).
func VerifyExecutable(command string) (string, error) {
	trimmed := strings.TrimSpace(command)
	if trimmed == "" {
		return "", fmt.Errorf("executable command is empty")
	}

	hasSep := strings.ContainsRune(trimmed, '/') || (runtime.GOOS == "windows" && strings.ContainsRune(trimmed, '\\'))
	if filepath.IsAbs(trimmed) || hasSep {
		candidate := trimmed
		if strings.HasPrefix(candidate, "~/") {
			if home, err := os.UserHomeDir(); err == nil {
				candidate = filepath.Join(home, candidate[2:])
			}
		}
		abs, err := filepath.Abs(candidate)
		if err != nil {
			return "", fmt.Errorf("resolve executable %q: %w", command, err)
		}
		info, err := os.Stat(abs)
		if err != nil {
			return "", fmt.Errorf("executable %q not found: %w", command, err)
		}
		if info.IsDir() {
			return "", fmt.Errorf("executable %q is a directory", command)
		}
		if runtime.GOOS != "windows" && info.Mode()&0o111 == 0 {
			return "", fmt.Errorf("executable %q is not executable", command)
		}
		return abs, nil
	}

	// First try normal LookPath, then scan universal PATH entries directly without mutating process env.
	if found, err := exec.LookPath(trimmed); err == nil {
		return found, nil
	}
	for _, dir := range filepath.SplitList(BuildUniversalPath("")) {
		candidate := filepath.Join(dir, trimmed)
		info, err := os.Stat(candidate)
		if err != nil || info.IsDir() {
			continue
		}
		if runtime.GOOS == "windows" || info.Mode()&0o111 != 0 {
			return candidate, nil
		}
	}
	return "", fmt.Errorf("executable %q not found in PATH", command)
}
