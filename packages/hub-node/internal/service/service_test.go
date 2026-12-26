package service

import (
	"encoding/xml"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRenderAllThreePlatformTemplatesAndZeroTokens(t *testing.T) {
	home := t.TempDir()
	dataDir := filepath.Join(home, ".hub-node-custom")
	webDist := filepath.Join(home, "dist")

	cfg := Config{
		ExecutablePath: filepath.Join(home, "bin", "hub-node"),
		ListenAddr:     "127.0.0.1:9910",
		DataDir:        dataDir,
		WebDist:        webDist,
		HomeDir:        home,
	}

	// 1. macOS LaunchAgent plist
	plistPath, plistXML, err := RenderLaunchAgentPlist(cfg)
	if err != nil {
		t.Fatalf("RenderLaunchAgentPlist: %v", err)
	}
	if !strings.HasSuffix(plistPath, filepath.Join("Library", "LaunchAgents", "com.hubbot.node.plist")) {
		t.Fatalf("unexpected plist path: %s", plistPath)
	}
	// Must be valid XML
	var xmlDoc any
	if err := xml.Unmarshal([]byte(plistXML), &xmlDoc); err != nil {
		t.Fatalf("rendered plist is not valid XML: %v\n%s", err, plistXML)
	}
	for _, want := range []string{"<string>com.hubbot.node</string>", "<key>RunAtLoad</key>", "<key>KeepAlive</key>", "<true/>", "hub-node.out.log", "--listen", "127.0.0.1:9910", "--data-dir", "--web-dist"} {
		if !strings.Contains(plistXML, want) {
			t.Fatalf("plist missing %q:\n%s", want, plistXML)
		}
	}
	assertNoCredentialFlags(t, "darwin plist", plistXML)

	// 2. Linux systemd --user unit
	unitPath, unitContent, err := RenderSystemdUserUnit(cfg)
	if err != nil {
		t.Fatalf("RenderSystemdUserUnit: %v", err)
	}
	if !strings.HasSuffix(unitPath, filepath.Join(".config", "systemd", "user", "hub-node.service")) {
		t.Fatalf("unexpected systemd unit path: %s", unitPath)
	}
	for _, want := range []string{"[Unit]", "[Service]", "ExecStart=", "Restart=on-failure", "RestartSec=5", "StartLimitBurst=5", "[Install]", "WantedBy=default.target", "--listen", "--data-dir", "--web-dist"} {
		if !strings.Contains(unitContent, want) {
			t.Fatalf("systemd unit missing %q:\n%s", want, unitContent)
		}
	}
	assertNoCredentialFlags(t, "linux unit", unitContent)

	// 3. Windows VBS + HKCU Run registry
	winCfg := cfg
	winCfg.ExecutablePath = `C:\Users\Alice\hub-node\hub-node.exe`
	winCfg.DataDir = filepath.Join(home, "win-data")
	vbsPath, vbsContent, regKey, regValName, regValData, err := RenderWindowsLaunchVBS(winCfg)
	if err != nil {
		t.Fatalf("RenderWindowsLaunchVBS: %v", err)
	}
	if !strings.HasSuffix(vbsPath, "hub-node-launch.vbs") {
		t.Fatalf("unexpected vbs path: %s", vbsPath)
	}
	if regKey != WindowsRunRegKey || regValName != WindowsRunValueName {
		t.Fatalf("unexpected registry target: %s / %s", regKey, regValName)
	}
	if !strings.Contains(regValData, "wscript.exe //B") || !strings.Contains(regValData, vbsPath) {
		t.Fatalf("unexpected registry value data: %q", regValData)
	}
	for _, want := range []string{"WScript.Shell", "shell.Run", ", 0, False", "--listen", "--data-dir"} {
		if !strings.Contains(vbsContent, want) {
			t.Fatalf("windows VBS missing %q:\n%s", want, vbsContent)
		}
	}
	assertNoCredentialFlags(t, "windows vbs", vbsContent+"\n"+regValData)
}

func assertNoCredentialFlags(t *testing.T, label, content string) {
	t.Helper()
	for _, forbidden := range []string{"--node-token", "--api-token", "HUB_NODE_TOKEN", "HUB_NODE_API_TOKEN", "hn_"} {
		if strings.Contains(content, forbidden) {
			t.Fatalf("%s must never embed credential flag/token %q:\n%s", label, forbidden, content)
		}
	}
}

func TestInstallUninstallDryRunAndIsolatedTempDir(t *testing.T) {
	home := t.TempDir()
	dataDir := filepath.Join(home, "node-data")

	// 1. Dry-run MUST NOT create any file on disk
	dryRes, err := Install(Config{
		ExecutablePath: "/opt/hub-node/hub-node",
		ListenAddr:     "127.0.0.1:9910",
		DataDir:        dataDir,
		HomeDir:        home,
		DryRun:         true,
		SkipOSControl:  true,
	})
	if err != nil {
		t.Fatalf("Install(dry-run): %v", err)
	}
	if !dryRes.DryRun || dryRes.Applied || dryRes.TargetPath == "" || dryRes.RenderedContent == "" {
		t.Fatalf("unexpected dry-run install result: %+v", dryRes)
	}
	if _, statErr := os.Stat(dryRes.TargetPath); !os.IsNotExist(statErr) {
		t.Fatalf("dry-run unexpectedly created target file %s", dryRes.TargetPath)
	}
	if !strings.Contains(FormatHumanResult(dryRes), "DRY-RUN") {
		t.Fatalf("FormatHumanResult missing DRY-RUN marker")
	}

	// 2. Apply inside isolated temp HomeDir with SkipOSControl=true (zero real host impact)
	applyRes, err := Install(Config{
		ExecutablePath: "/opt/hub-node/hub-node",
		ListenAddr:     "127.0.0.1:9910",
		DataDir:        dataDir,
		HomeDir:        home,
		DryRun:         false,
		SkipOSControl:  true,
	})
	if err != nil {
		t.Fatalf("Install(isolated): %v", err)
	}
	if !applyRes.Applied {
		t.Fatalf("expected Applied=true, got %+v", applyRes)
	}
	if !strings.HasPrefix(applyRes.TargetPath, home) {
		t.Fatalf("safety guard: targetPath %q escaped temp home %q", applyRes.TargetPath, home)
	}
	raw, err := os.ReadFile(applyRes.TargetPath)
	if err != nil {
		t.Fatalf("read installed config: %v", err)
	}
	assertNoCredentialFlags(t, "installed config", string(raw))

	// 3. Uninstall dry-run preserves file
	uDry, err := Uninstall(Config{
		DataDir:       dataDir,
		HomeDir:       home,
		DryRun:        true,
		SkipOSControl: true,
	})
	if err != nil {
		t.Fatalf("Uninstall(dry-run): %v", err)
	}
	if !uDry.DryRun || uDry.Applied {
		t.Fatalf("unexpected uninstall dry-run: %+v", uDry)
	}
	if _, statErr := os.Stat(applyRes.TargetPath); statErr != nil {
		t.Fatalf("uninstall dry-run unexpectedly removed %s", applyRes.TargetPath)
	}

	// 4. Uninstall isolated removes file cleanly
	uRes, err := Uninstall(Config{
		DataDir:       dataDir,
		HomeDir:       home,
		DryRun:        false,
		SkipOSControl: true,
	})
	if err != nil {
		t.Fatalf("Uninstall(isolated): %v", err)
	}
	if !uRes.Applied {
		t.Fatalf("expected uninstall Applied=true, got %+v", uRes)
	}
	if _, statErr := os.Stat(applyRes.TargetPath); !os.IsNotExist(statErr) {
		t.Fatalf("expected target file %s to be removed after uninstall", applyRes.TargetPath)
	}
}
