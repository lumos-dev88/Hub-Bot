//go:build windows

package acp

import (
	"fmt"
	"os/exec"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

const (
	jobObjectExtendedLimitInformation = 9
	jobObjectLimitKillOnJobClose      = 0x00002000
	processSetQuota                   = 0x0100
	processTerminate                  = 0x0001
)

var (
	kernel32DLL                 = syscall.NewLazyDLL("kernel32.dll")
	procCreateJobObjectW        = kernel32DLL.NewProc("CreateJobObjectW")
	procSetInformationJobObject = kernel32DLL.NewProc("SetInformationJobObject")
	procAssignProcessToJob      = kernel32DLL.NewProc("AssignProcessToJobObject")
	procTerminateJobObject      = kernel32DLL.NewProc("TerminateJobObject")
)

type ioCounters struct {
	ReadOperationCount  uint64
	WriteOperationCount uint64
	OtherOperationCount uint64
	ReadTransferCount   uint64
	WriteTransferCount  uint64
	OtherTransferCount  uint64
}

type jobObjectBasicLimitInformation struct {
	PerProcessUserTimeLimit int64
	PerJobUserTimeLimit     int64
	LimitFlags              uint32
	MinimumWorkingSetSize   uintptr
	MaximumWorkingSetSize   uintptr
	ActiveProcessLimit      uint32
	Affinity                uintptr
	PriorityClass           uint32
	SchedulingClass         uint32
}

type jobObjectExtendedLimitInfo struct {
	BasicLimitInformation jobObjectBasicLimitInformation
	IoInfo                ioCounters
	ProcessMemoryLimit    uintptr
	JobMemoryLimit        uintptr
	PeakProcessMemoryUsed uintptr
	PeakJobMemoryUsed     uintptr
}

type procGroupHandle struct {
	mu  sync.Mutex
	job syscall.Handle
}

func configureProcGroup(_ *exec.Cmd) {}

// attachProcGroup binds the spawned Windows ACP child process to a dedicated Job Object
// configured with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE so TerminateJobObject/CloseHandle
// reaps the entire process tree including grandchildren. If nested Job assignment is
// restricted by the host environment, logs a warning and gracefully falls back to nil.
func attachProcGroup(cmd *exec.Cmd, warnFn func(string)) *procGroupHandle {
	if cmd == nil || cmd.Process == nil || cmd.Process.Pid <= 0 {
		return nil
	}

	jobRaw, _, createErr := procCreateJobObjectW.Call(0, 0)
	if jobRaw == 0 {
		if warnFn != nil {
			warnFn(fmt.Sprintf("CreateJobObjectW failed (falling back to Process.Kill): %v", createErr))
		}
		return nil
	}
	jobHandle := syscall.Handle(jobRaw)

	var info jobObjectExtendedLimitInfo
	info.BasicLimitInformation.LimitFlags = jobObjectLimitKillOnJobClose
	r1, _, setErr := procSetInformationJobObject.Call(
		uintptr(jobHandle),
		jobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)),
		unsafe.Sizeof(info),
	)
	if r1 == 0 {
		_ = syscall.CloseHandle(jobHandle)
		if warnFn != nil {
			warnFn(fmt.Sprintf("SetInformationJobObject(KILL_ON_JOB_CLOSE) failed (falling back to Process.Kill): %v", setErr))
		}
		return nil
	}

	procHandle, openErr := syscall.OpenProcess(processSetQuota|processTerminate, false, uint32(cmd.Process.Pid))
	if openErr != nil {
		_ = syscall.CloseHandle(jobHandle)
		if warnFn != nil {
			warnFn(fmt.Sprintf("OpenProcess(pid=%d) for Job Object failed (falling back to Process.Kill): %v", cmd.Process.Pid, openErr))
		}
		return nil
	}
	defer syscall.CloseHandle(procHandle)

	r2, _, assignErr := procAssignProcessToJob.Call(uintptr(jobHandle), uintptr(procHandle))
	if r2 == 0 {
		_ = syscall.CloseHandle(jobHandle)
		if warnFn != nil {
			warnFn(fmt.Sprintf("AssignProcessToJobObject(pid=%d) restricted/failed (falling back to Process.Kill): %v", cmd.Process.Pid, assignErr))
		}
		return nil
	}

	return &procGroupHandle{job: jobHandle}
}

func releaseProcGroup(pg *procGroupHandle) {
	if pg == nil {
		return
	}
	pg.mu.Lock()
	h := pg.job
	pg.job = 0
	pg.mu.Unlock()
	if h != 0 {
		_ = syscall.CloseHandle(h)
	}
}

func terminateProcessTree(cmd *exec.Cmd, pg *procGroupHandle, waitCh <-chan error, grace time.Duration) {
	if pg != nil {
		pg.mu.Lock()
		h := pg.job
		pg.job = 0
		pg.mu.Unlock()
		if h != 0 {
			_, _, _ = procTerminateJobObject.Call(uintptr(h), 1)
			_ = syscall.CloseHandle(h)
		}
	}

	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
	}

	if waitCh == nil {
		return
	}
	timer := time.NewTimer(grace)
	defer timer.Stop()
	select {
	case <-waitCh:
	case <-timer.C:
	}
}
