//go:build windows

package acp

func isProcessAlive(_ int) bool {
	return false
}
