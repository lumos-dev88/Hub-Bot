//go:build !darwin && !linux && !windows

package service

import (
	"fmt"
	goruntime "runtime"
)

func Install(_ Config) (ActionResult, error) {
	return ActionResult{}, fmt.Errorf("user-level auto-start install is not supported on %s", goruntime.GOOS)
}

func Uninstall(_ Config) (ActionResult, error) {
	return ActionResult{}, fmt.Errorf("user-level auto-start uninstall is not supported on %s", goruntime.GOOS)
}
