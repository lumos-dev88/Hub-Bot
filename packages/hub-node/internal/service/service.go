package service

import (
	"bytes"
	"encoding/xml"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/lumos-dev88/hub-bot/packages/hub-node/internal/store"
)

const (
	DarwinLaunchAgentLabel = "com.hubbot.node"
	LinuxSystemdUnitName   = "hub-node.service"
	WindowsRunRegKey       = `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`
	WindowsRunValueName    = "HubBotNode"
	WindowsVBSFileName     = "hub-node-launch.vbs"
)

// Config configures user-level auto-start installation and uninstallation.
// Sensitive credentials (nodeToken / apiToken) are deliberately absent so they can
// never be written into OS startup arguments or launch scripts.
type Config struct {
	ExecutablePath string
	ListenAddr     string
	DataDir        string
	WebDist        string
	HomeDir        string
	DryRun         bool
	SkipOSControl  bool // For unit tests to verify file writes without invoking launchctl/systemctl/reg.exe.
}

// ActionResult summarizes an install or uninstall operation (or dry-run preview).
type ActionResult struct {
	Action           string   `json:"action"`
	OS               string   `json:"os"`
	DryRun           bool     `json:"dryRun"`
	TargetPath       string   `json:"targetPath"`
	SecondaryTarget  string   `json:"secondaryTarget,omitempty"`
	RenderedContent  string   `json:"renderedContent,omitempty"`
	Commands         []string `json:"commands,omitempty"`
	Warnings         []string `json:"warnings,omitempty"`
	Applied          bool     `json:"applied"`
	Message          string   `json:"message"`
}

func resolveConfig(cfg Config) (Config, error) {
	out := cfg
	if strings.TrimSpace(out.HomeDir) == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return Config{}, fmt.Errorf("resolve user home dir: %w", err)
		}
		out.HomeDir = home
	}
	if strings.TrimSpace(out.ExecutablePath) == "" {
		exe, err := os.Executable()
		if err != nil {
			return Config{}, fmt.Errorf("resolve executable path: %w", err)
		}
		out.ExecutablePath = exe
	}
	if strings.TrimSpace(out.ListenAddr) == "" {
		out.ListenAddr = "127.0.0.1:9910"
	}
	if strings.TrimSpace(out.DataDir) == "" {
		if envDir := strings.TrimSpace(os.Getenv("HUB_NODE_DIR")); envDir != "" {
			resolved, err := store.ResolveDataDir(envDir)
			if err != nil {
				return Config{}, err
			}
			out.DataDir = resolved
		} else {
			out.DataDir = filepath.Join(out.HomeDir, ".hub-node")
		}
	} else {
		resolved, err := store.ResolveDataDir(out.DataDir)
		if err != nil {
			return Config{}, err
		}
		out.DataDir = resolved
	}
	out.WebDist = strings.TrimSpace(out.WebDist)
	return out, nil
}

// BuildStartArgs constructs non-sensitive CLI arguments for the user-level daemon.
// Never includes --node-token or --api-token; runtime secrets remain inside 0600 node.yaml.
func BuildStartArgs(cfg Config) []string {
	args := []string{
		"--listen", cfg.ListenAddr,
		"--data-dir", cfg.DataDir,
	}
	if cfg.WebDist != "" {
		args = append(args, "--web-dist", cfg.WebDist)
	}
	return args
}

// RenderLaunchAgentPlist renders the macOS LaunchAgent plist path and XML content.
func RenderLaunchAgentPlist(cfg Config) (string, string, error) {
	resolved, err := resolveConfig(cfg)
	if err != nil {
		return "", "", err
	}
	plistPath := filepath.Join(resolved.HomeDir, "Library", "LaunchAgents", DarwinLaunchAgentLabel+".plist")
	logPath := filepath.Join(resolved.DataDir, "hub-node.out.log")
	programArgs := append([]string{resolved.ExecutablePath}, BuildStartArgs(resolved)...)

	var b strings.Builder
	b.WriteString(`<?xml version="1.0" encoding="UTF-8"?>` + "\n")
	b.WriteString(`<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">` + "\n")
	b.WriteString(`<plist version="1.0">` + "\n")
	b.WriteString(`<dict>` + "\n")
	b.WriteString("\t<key>Label</key>\n")
	b.WriteString("\t<string>" + xmlEscape(DarwinLaunchAgentLabel) + "</string>\n")
	b.WriteString("\t<key>ProgramArguments</key>\n")
	b.WriteString("\t<array>\n")
	for _, arg := range programArgs {
		b.WriteString("\t\t<string>" + xmlEscape(arg) + "</string>\n")
	}
	b.WriteString("\t</array>\n")
	b.WriteString("\t<key>RunAtLoad</key>\n")
	b.WriteString("\t<true/>\n")
	b.WriteString("\t<key>KeepAlive</key>\n")
	b.WriteString("\t<true/>\n")
	b.WriteString("\t<key>StandardOutPath</key>\n")
	b.WriteString("\t<string>" + xmlEscape(logPath) + "</string>\n")
	b.WriteString("\t<key>StandardErrorPath</key>\n")
	b.WriteString("\t<string>" + xmlEscape(logPath) + "</string>\n")
	b.WriteString(`</dict>` + "\n")
	b.WriteString(`</plist>` + "\n")
	return plistPath, b.String(), nil
}

// RenderSystemdUserUnit renders the Linux systemd --user unit path and INI content.
func RenderSystemdUserUnit(cfg Config) (string, string, error) {
	resolved, err := resolveConfig(cfg)
	if err != nil {
		return "", "", err
	}
	unitPath := filepath.Join(resolved.HomeDir, ".config", "systemd", "user", LinuxSystemdUnitName)
	programArgs := append([]string{resolved.ExecutablePath}, BuildStartArgs(resolved)...)
	quoted := make([]string, 0, len(programArgs))
	for _, a := range programArgs {
		quoted = append(quoted, quoteSystemdArg(a))
	}

	var b strings.Builder
	b.WriteString("[Unit]\n")
	b.WriteString("Description=Hub-Bot Edge Node Daemon (hub-node)\n")
	b.WriteString("After=network-online.target\n")
	b.WriteString("Wants=network-online.target\n\n")
	b.WriteString("[Service]\n")
	b.WriteString("Type=simple\n")
	b.WriteString("ExecStart=" + strings.Join(quoted, " ") + "\n")
	b.WriteString("Restart=on-failure\n")
	b.WriteString("RestartSec=5\n")
	b.WriteString("StartLimitIntervalSec=60\n")
	b.WriteString("StartLimitBurst=5\n\n")
	b.WriteString("[Install]\n")
	b.WriteString("WantedBy=default.target\n")
	return unitPath, b.String(), nil
}

// RenderWindowsLaunchVBS renders the Windows silent VBS launcher and HKCU Run registry details.
func RenderWindowsLaunchVBS(cfg Config) (vbsPath string, vbsContent string, regKey string, regValueName string, regValueData string, err error) {
	resolved, err := resolveConfig(cfg)
	if err != nil {
		return "", "", "", "", "", err
	}
	vbsPath = filepath.Join(resolved.DataDir, WindowsVBSFileName)
	programArgs := append([]string{resolved.ExecutablePath}, BuildStartArgs(resolved)...)
	cmdParts := make([]string, 0, len(programArgs))
	for _, a := range programArgs {
		cmdParts = append(cmdParts, `"`+strings.ReplaceAll(a, `"`, `""`)+`"`)
	}
	cmdLine := strings.Join(cmdParts, " ")

	var b strings.Builder
	b.WriteString("' Hub-Bot Edge Node silent background launcher (user-level auto-start)\n")
	b.WriteString("Set shell = CreateObject(\"WScript.Shell\")\n")
	b.WriteString("shell.Run \"" + escapeVBSString(cmdLine) + "\", 0, False\n")

	regKey = WindowsRunRegKey
	regValueName = WindowsRunValueName
	regValueData = fmt.Sprintf(`wscript.exe //B "%s"`, vbsPath)
	return vbsPath, b.String(), regKey, regValueName, regValueData, nil
}

func xmlEscape(raw string) string {
	var buf bytes.Buffer
	_ = xml.EscapeText(&buf, []byte(raw))
	return buf.String()
}

func quoteSystemdArg(raw string) string {
	escaped := strings.ReplaceAll(raw, `\`, `\\`)
	escaped = strings.ReplaceAll(escaped, `"`, `\"`)
	escaped = strings.ReplaceAll(escaped, `%`, `%%`)
	return `"` + escaped + `"`
}

func escapeVBSString(raw string) string {
	return strings.ReplaceAll(raw, `"`, `""`)
}

// FormatHumanResult renders a concise CLI summary for install/uninstall output.
func FormatHumanResult(res ActionResult) string {
	var b strings.Builder
	mode := "APPLIED"
	if res.DryRun {
		mode = "DRY-RUN"
	}
	b.WriteString(fmt.Sprintf("hub-node %s [%s · %s]\n", res.Action, mode, res.OS))
	b.WriteString(fmt.Sprintf("Target: %s\n", res.TargetPath))
	if res.SecondaryTarget != "" {
		b.WriteString(fmt.Sprintf("Registry/Secondary: %s\n", res.SecondaryTarget))
	}
	if res.Message != "" {
		b.WriteString(fmt.Sprintf("Status: %s\n", res.Message))
	}
	for _, cmd := range res.Commands {
		b.WriteString(fmt.Sprintf("Command: %s\n", cmd))
	}
	for _, w := range res.Warnings {
		b.WriteString(fmt.Sprintf("Warning: %s\n", w))
	}
	if res.DryRun && res.RenderedContent != "" {
		b.WriteString("--- Generated Config ---\n")
		b.WriteString(res.RenderedContent)
		if !strings.HasSuffix(res.RenderedContent, "\n") {
			b.WriteString("\n")
		}
	}
	return b.String()
}
