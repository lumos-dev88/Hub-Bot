//go:build linux

package service

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/store"
)

func Install(cfg Config) (ActionResult, error) {
	resolved, err := resolveConfig(cfg)
	if err != nil {
		return ActionResult{}, err
	}
	unitPath, content, err := RenderSystemdUserUnit(resolved)
	if err != nil {
		return ActionResult{}, err
	}

	cmds := []string{
		"systemctl --user daemon-reload",
		"systemctl --user enable --now " + LinuxSystemdUnitName,
	}

	res := ActionResult{
		Action:          "install",
		OS:              "linux",
		DryRun:          resolved.DryRun,
		TargetPath:      unitPath,
		RenderedContent: content,
		Commands:        cmds,
	}
	if resolved.DryRun {
		res.Message = "dry-run only: unit file not written and systemctl not invoked"
		return res, nil
	}

	if err := store.EnsurePrivateDir(resolved.DataDir); err != nil {
		return res, fmt.Errorf("ensure data dir: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(unitPath), 0o755); err != nil {
		return res, fmt.Errorf("create systemd user dir: %w", err)
	}
	if err := store.WriteFileAtomic(unitPath, []byte(content)); err != nil {
		return res, fmt.Errorf("write systemd user unit: %w", err)
	}
	res.Applied = true

	if resolved.SkipOSControl {
		res.Message = "systemd user unit written (OS service control skipped)"
		return res, nil
	}

	if out, err := exec.Command("systemctl", "--user", "daemon-reload").CombinedOutput(); err != nil {
		res.Warnings = append(res.Warnings, fmt.Sprintf("systemctl --user daemon-reload failed: %v (%s)", err, strings.TrimSpace(string(out))))
	}
	if out, err := exec.Command("systemctl", "--user", "enable", "--now", LinuxSystemdUnitName).CombinedOutput(); err != nil {
		res.Warnings = append(res.Warnings, fmt.Sprintf("systemctl --user enable --now failed: %v (%s)", err, strings.TrimSpace(string(out))))
	}
	res.Message = "Linux systemd user service installed"
	return res, nil
}

func Uninstall(cfg Config) (ActionResult, error) {
	resolved, err := resolveConfig(cfg)
	if err != nil {
		return ActionResult{}, err
	}
	unitPath := filepath.Join(resolved.HomeDir, ".config", "systemd", "user", LinuxSystemdUnitName)
	cmds := []string{
		"systemctl --user disable --now " + LinuxSystemdUnitName,
		"systemctl --user daemon-reload",
	}

	res := ActionResult{
		Action:     "uninstall",
		OS:         "linux",
		DryRun:     resolved.DryRun,
		TargetPath: unitPath,
		Commands:   cmds,
	}
	if resolved.DryRun {
		res.Message = "dry-run only: unit file not removed and systemctl not invoked"
		return res, nil
	}

	if !resolved.SkipOSControl {
		_ = exec.Command("systemctl", "--user", "disable", "--now", LinuxSystemdUnitName).Run()
	}
	if err := os.Remove(unitPath); err != nil && !os.IsNotExist(err) {
		return res, fmt.Errorf("remove systemd user unit: %w", err)
	}
	if !resolved.SkipOSControl {
		_ = exec.Command("systemctl", "--user", "daemon-reload").Run()
	}
	res.Applied = true
	res.Message = "Linux systemd user service uninstalled"
	return res, nil
}
