//go:build darwin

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
	plistPath, content, err := RenderLaunchAgentPlist(resolved)
	if err != nil {
		return ActionResult{}, err
	}

	uid := os.Getuid()
	domainTarget := fmt.Sprintf("gui/%d", uid)
	cmds := []string{
		fmt.Sprintf("launchctl bootout %s %s", domainTarget, plistPath),
		fmt.Sprintf("launchctl bootstrap %s %s", domainTarget, plistPath),
	}

	res := ActionResult{
		Action:          "install",
		OS:              "darwin",
		DryRun:          resolved.DryRun,
		TargetPath:      plistPath,
		RenderedContent: content,
		Commands:        cmds,
	}
	if resolved.DryRun {
		res.Message = "dry-run only: no files written and launchctl not invoked"
		return res, nil
	}

	if err := store.EnsurePrivateDir(resolved.DataDir); err != nil {
		return res, fmt.Errorf("ensure data dir: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(plistPath), 0o755); err != nil {
		return res, fmt.Errorf("create LaunchAgents dir: %w", err)
	}
	if err := store.WriteFileAtomic(plistPath, []byte(content)); err != nil {
		return res, fmt.Errorf("write LaunchAgent plist: %w", err)
	}
	res.Applied = true

	if resolved.SkipOSControl {
		res.Message = "LaunchAgent plist written (OS service control skipped)"
		return res, nil
	}

	_ = exec.Command("launchctl", "bootout", domainTarget, plistPath).Run()
	if out, runErr := exec.Command("launchctl", "bootstrap", domainTarget, plistPath).CombinedOutput(); runErr != nil {
		// Fallback to legacy launchctl load for older/headless macOS contexts.
		if loadOut, loadErr := exec.Command("launchctl", "load", "-w", plistPath).CombinedOutput(); loadErr != nil {
			res.Warnings = append(res.Warnings, fmt.Sprintf("launchctl bootstrap/load failed (%v: %s / %s); plist is written and will load on next login", runErr, strings.TrimSpace(string(out)), strings.TrimSpace(string(loadOut))))
		}
	}
	res.Message = "macOS LaunchAgent installed"
	return res, nil
}

func Uninstall(cfg Config) (ActionResult, error) {
	resolved, err := resolveConfig(cfg)
	if err != nil {
		return ActionResult{}, err
	}
	plistPath := filepath.Join(resolved.HomeDir, "Library", "LaunchAgents", DarwinLaunchAgentLabel+".plist")
	uid := os.Getuid()
	domainTarget := fmt.Sprintf("gui/%d", uid)
	cmds := []string{
		fmt.Sprintf("launchctl bootout %s %s", domainTarget, plistPath),
	}

	res := ActionResult{
		Action:     "uninstall",
		OS:         "darwin",
		DryRun:     resolved.DryRun,
		TargetPath: plistPath,
		Commands:   cmds,
	}
	if resolved.DryRun {
		res.Message = "dry-run only: plist not removed and launchctl not invoked"
		return res, nil
	}

	if !resolved.SkipOSControl {
		_ = exec.Command("launchctl", "bootout", domainTarget, plistPath).Run()
		_ = exec.Command("launchctl", "unload", "-w", plistPath).Run()
	}

	if err := os.Remove(plistPath); err != nil && !os.IsNotExist(err) {
		return res, fmt.Errorf("remove LaunchAgent plist: %w", err)
	}
	res.Applied = true
	res.Message = "macOS LaunchAgent uninstalled"
	return res, nil
}
