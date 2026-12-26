//go:build windows

package service

import (
	"fmt"
	"os"
	"os/exec"
	"strings"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/store"
)

func Install(cfg Config) (ActionResult, error) {
	resolved, err := resolveConfig(cfg)
	if err != nil {
		return ActionResult{}, err
	}
	vbsPath, vbsContent, regKey, regValueName, regValueData, err := RenderWindowsLaunchVBS(resolved)
	if err != nil {
		return ActionResult{}, err
	}

	cmds := []string{
		fmt.Sprintf(`reg.exe add "%s" /v "%s" /t REG_SZ /d "%s" /f`, regKey, regValueName, regValueData),
	}

	res := ActionResult{
		Action:          "install",
		OS:              "windows",
		DryRun:          resolved.DryRun,
		TargetPath:      vbsPath,
		SecondaryTarget: regKey + `\` + regValueName,
		RenderedContent: vbsContent,
		Commands:        cmds,
	}
	if resolved.DryRun {
		res.Message = "dry-run only: launcher script not written and HKCU Run registry not modified"
		return res, nil
	}

	if err := store.EnsurePrivateDir(resolved.DataDir); err != nil {
		return res, fmt.Errorf("ensure data dir: %w", err)
	}
	if err := store.WriteFileAtomic(vbsPath, []byte(vbsContent)); err != nil {
		return res, fmt.Errorf("write Windows VBS launcher: %w", err)
	}
	res.Applied = true

	if resolved.SkipOSControl {
		res.Message = "Windows VBS launcher written (HKCU registry update skipped)"
		return res, nil
	}

	out, regErr := exec.Command("reg.exe", "add", regKey, "/v", regValueName, "/t", "REG_SZ", "/d", regValueData, "/f").CombinedOutput()
	if regErr != nil {
		return res, fmt.Errorf("register HKCU Run entry: %w (%s)", regErr, strings.TrimSpace(string(out)))
	}
	res.Message = "Windows user-level auto-start installed"
	return res, nil
}

func Uninstall(cfg Config) (ActionResult, error) {
	resolved, err := resolveConfig(cfg)
	if err != nil {
		return ActionResult{}, err
	}
	vbsPath, _, regKey, regValueName, _, err := RenderWindowsLaunchVBS(resolved)
	if err != nil {
		return ActionResult{}, err
	}

	cmds := []string{
		fmt.Sprintf(`reg.exe delete "%s" /v "%s" /f`, regKey, regValueName),
	}

	res := ActionResult{
		Action:          "uninstall",
		OS:              "windows",
		DryRun:          resolved.DryRun,
		TargetPath:      vbsPath,
		SecondaryTarget: regKey + `\` + regValueName,
		Commands:        cmds,
	}
	if resolved.DryRun {
		res.Message = "dry-run only: launcher script not removed and HKCU Run registry not modified"
		return res, nil
	}

	if !resolved.SkipOSControl {
		_ = exec.Command("reg.exe", "delete", regKey, "/v", regValueName, "/f").Run()
	}
	if err := os.Remove(vbsPath); err != nil && !os.IsNotExist(err) {
		return res, fmt.Errorf("remove Windows VBS launcher: %w", err)
	}
	res.Applied = true
	res.Message = "Windows user-level auto-start uninstalled"
	return res, nil
}
