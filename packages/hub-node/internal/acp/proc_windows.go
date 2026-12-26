//go:build windows

package acp

import (
	"os/exec"
	"time"
)

func configureProcGroup(_ *exec.Cmd) {}

func terminateProcessTree(cmd *exec.Cmd, waitCh <-chan error, grace time.Duration) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	_ = cmd.Process.Kill()
	timer := time.NewTimer(grace)
	defer timer.Stop()
	select {
	case <-waitCh:
	case <-timer.C:
	}
}
