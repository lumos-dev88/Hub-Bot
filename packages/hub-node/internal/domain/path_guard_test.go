package domain

import "testing"

func TestIsUNCNetworkPath(t *testing.T) {
	safeLocal := []string{
		"",
		`D:\代码\test`,
		`C:\Users\alice\repo`,
		`\\?\D:\代码\test`,
		`\\?\C:\very\long\path\file.txt`,
		`/Users/a`,
		`/tmp/hub-node-test`,
		`///tmp/normalized`,
		`src/main.go`,
		`./relative/path`,
		`plain-dir-with-100%-literal`,
	}
	for _, p := range safeLocal {
		if IsUNCNetworkPath(p) {
			t.Errorf("IsUNCNetworkPath(%q) = true, want false (must not false-positive on local paths)", p)
		}
	}

	blockedUNC := []string{
		`\\evil.com\share`,
		`\\10.0.0.1\c$`,
		`//10.0.0.1/c$`,
		`//evil.com/share/file.txt`,
		`\/evil.com\share`,
		`/\evil.com/share`,
		`\\?\UNC\evil\share`,
		`\\?\unc\10.0.0.1\c$`,
		`//?/UNC/evil/share`,
		`%5C%5Cevil%5Cs`,
		`%5c%5cevil.com%5cshare`,
		`%2F%2F10.0.0.1%2Fc$`,
		`%255C%255Cevil%255Cshare`,
		`%25255C%25255Cevil%25255Cshare`,
		`%2525255C%2525255Cevil%2525255Cshare`,
		`%5C%5C?%5CUNC%5Cevil%5Cshare`,
	}
	for _, p := range blockedUNC {
		if !IsUNCNetworkPath(p) {
			t.Errorf("IsUNCNetworkPath(%q) = false, want true", p)
		}
	}
}
