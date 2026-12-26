package acp

import (
	"fmt"
	"strings"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/domain"
)

type presetDef struct {
	ID       domain.FrameworkID
	Label    string
	Command  string
	Args     []string
	ExtraEnv map[string]string
}

var builtinPresets = []presetDef{
	{
		ID:       domain.FrameworkAntigravity,
		Label:    "Antigravity (ACP)",
		Command:  "agy",
		Args:     []string{"acp"},
		ExtraEnv: map[string]string{"AGY_CLI_DISABLE_AUTO_UPDATE": "true"},
	},
	{
		ID:      domain.FrameworkOpenCode,
		Label:   "OpenCode (ACP)",
		Command: "opencode",
		Args:    []string{"acp"},
	},
}

// DetectFrameworks probes the host PATH for built-in ACP CLIs and includes the custom option.
func DetectFrameworks() []domain.DetectedFramework {
	out := make([]domain.DetectedFramework, 0, len(builtinPresets)+1)
	for _, p := range builtinPresets {
		argsCopy := append([]string(nil), p.Args...)
		resolved, err := VerifyExecutable(p.Command)
		item := domain.DetectedFramework{
			ID:        p.ID,
			Label:     p.Label,
			Command:   p.Command,
			Args:      argsCopy,
			Available: err == nil,
		}
		if err == nil {
			item.ResolvedPath = resolved
		}
		out = append(out, item)
	}
	out = append(out, domain.DetectedFramework{
		ID:        domain.FrameworkCustom,
		Label:     "Custom ACP Command",
		Command:   "",
		Args:      []string{},
		Available: true,
	})
	return out
}

// ResolveLaunchSpec returns the effective command, args, and extra env for a Bot record.
func ResolveLaunchSpec(bot domain.NodeBotRecord) (string, []string, map[string]string, error) {
	switch bot.Framework {
	case domain.FrameworkAntigravity, domain.FrameworkOpenCode:
		var preset presetDef
		for _, p := range builtinPresets {
			if p.ID == bot.Framework {
				preset = p
				break
			}
		}
		cmd := strings.TrimSpace(bot.Command)
		if cmd == "" {
			cmd = preset.Command
		}
		var args []string
		if len(bot.Args) > 0 {
			args = append([]string(nil), bot.Args...)
		} else {
			args = append([]string(nil), preset.Args...)
		}
		if bot.Framework == domain.FrameworkAntigravity && bot.EffectiveSkipPermissions() {
			hasFlag := false
			for _, a := range args {
				if a == "--dangerously-skip-permissions" {
					hasFlag = true
					break
				}
			}
			if !hasFlag {
				args = append(args, "--dangerously-skip-permissions")
			}
		}
		extra := make(map[string]string, len(preset.ExtraEnv))
		for k, v := range preset.ExtraEnv {
			extra[k] = v
		}
		return cmd, args, extra, nil

	case domain.FrameworkCustom:
		cmd := strings.TrimSpace(bot.Command)
		if cmd == "" {
			return "", nil, nil, fmt.Errorf("custom framework requires non-empty command")
		}
		args := append([]string(nil), bot.Args...)
		return cmd, args, nil, nil

	default:
		return "", nil, nil, fmt.Errorf("unsupported framework: %q", bot.Framework)
	}
}

// NewRunnerFactory returns a domain.RunnerFactory creating standard ACP v1 adapters.
func NewRunnerFactory() domain.RunnerFactory {
	return func(bot domain.NodeBotRecord) (domain.AgentRunner, error) {
		cmd, args, extraEnv, err := ResolveLaunchSpec(bot)
		if err != nil {
			return nil, err
		}
		return NewAdapter(AdapterConfig{
			Framework: bot.Framework,
			Command:   cmd,
			Args:      args,
			ExtraEnv:  extraEnv,
		}), nil
	}
}
