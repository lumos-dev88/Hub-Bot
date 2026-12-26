//go:build !windows

package acp

import (
	"errors"
	"os/exec"
	"syscall"
	"time"
)

type procGroupHandle struct{}

func configureProcGroup(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setpgid: true,
	}
}

func attachProcGroup(_ *exec.Cmd, _ func(string)) *procGroupHandle {
	return nil
}

func releaseProcGroup(_ *procGroupHandle) {}

func procGroupAlive(pgid int) bool {
	err := syscall.Kill(-pgid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}

// terminateProcessTree signals the entire Unix process group (-pgid) with SIGTERM,
// escalating to SIGKILL after grace so neither the direct child nor any stubborn
// grandchildren can survive or become zombies.
func terminateProcessTree(cmd *exec.Cmd, _ *procGroupHandle, waitCh <-chan error, grace time.Duration) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	pgid := cmd.Process.Pid
	if pgid <= 0 {
		return
	}

	// If the direct child already exited AND no members remain in the process group, nothing to signal.
	if !procGroupAlive(pgid) {
		select {
		case <-waitCh:
		default:
		}
		return
	}

	_ = syscall.Kill(-pgid, syscall.SIGTERM)

	deadline := time.Now().Add(grace)
	for time.Now().Before(deadline) {
		if !procGroupAlive(pgid) {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}

	if procGroupAlive(pgid) {
		_ = syscall.Kill(-pgid, syscall.SIGKILL)
	}

	killDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(killDeadline) {
		if !procGroupAlive(pgid) {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}

	waitTimer := time.NewTimer(2 * time.Second)
	defer waitTimer.Stop()
	select {
	case <-waitCh:
	case <-waitTimer.C:
	}
}
