package domain

import "strings"

// IsUNCNetworkPath detects Windows SMB/UNC network paths (such as \\host\share,
// //host/share, \/host/share, and \\?\UNC\host\share), including up to 4 rounds of
// URL percent-encoding bypasses (%5C, %2F, %255C), to prevent outbound NTLM credential
// leakage. Normal local paths (D:\代码\test, \\?\D:\..., /Users/a, relative paths)
// return false.
func IsUNCNetworkPath(raw string) bool {
	s := strings.TrimSpace(raw)
	if s == "" {
		return false
	}
	if checkUNCLiteral(s) {
		return true
	}
	cur := s
	for i := 0; i < 4; i++ {
		next, changed := percentDecodeOnce(cur)
		if !changed {
			break
		}
		cur = strings.TrimSpace(next)
		if checkUNCLiteral(cur) {
			return true
		}
	}
	return false
}

func checkUNCLiteral(s string) bool {
	if len(s) < 2 {
		return false
	}
	// Must begin with two slashes/backslashes (\\, //, \/, or /\)
	if !isSlash(s[0]) || !isSlash(s[1]) {
		return false
	}

	// Normalize leading prefix to forward slashes for uniform inspection.
	norm := strings.ReplaceAll(s, "\\", "/")

	// Extended-length or device namespace: //?/ or //./
	if strings.HasPrefix(norm, "//?/") || strings.HasPrefix(norm, "//./") {
		rest := norm[4:]
		// Explicit UNC namespace: \\?\UNC\... or \\.\UNC\...
		if len(rest) >= 3 && strings.EqualFold(rest[:3], "unc") && (len(rest) == 3 || rest[3] == '/') {
			return true
		}
		// Local drive long path: \\?\C:\... or \\?\D:\... -> safe local path
		if len(rest) >= 2 && isASCIIAlpha(rest[0]) && rest[1] == ':' {
			return false
		}
		// Other device paths without a local drive prefix are treated conservatively as non-UNC unless UNC matched.
		return false
	}

	// Reject \\host\share, //host/share, \/host/share (must have a non-slash host character after the leading 2 slashes).
	// Triple leading slashes like ///tmp are POSIX root normalization, not a UNC host.
	if len(norm) >= 3 && norm[2] != '/' {
		return true
	}
	return false
}

func isSlash(b byte) bool {
	return b == '\\' || b == '/'
}

func isASCIIAlpha(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

// percentDecodeOnce decodes valid %XX hex escapes without touching '+' or invalid '%' literals.
func percentDecodeOnce(s string) (string, bool) {
	if !strings.ContainsRune(s, '%') {
		return s, false
	}
	var b strings.Builder
	b.Grow(len(s))
	changed := false
	for i := 0; i < len(s); i++ {
		if s[i] == '%' && i+2 < len(s) {
			hi, ok1 := fromHex(s[i+1])
			lo, ok2 := fromHex(s[i+2])
			if ok1 && ok2 {
				b.WriteByte((hi << 4) | lo)
				i += 2
				changed = true
				continue
			}
		}
		b.WriteByte(s[i])
	}
	return b.String(), changed
}

func fromHex(c byte) (byte, bool) {
	switch {
	case c >= '0' && c <= '9':
		return c - '0', true
	case c >= 'a' && c <= 'f':
		return c - 'a' + 10, true
	case c >= 'A' && c <= 'F':
		return c - 'A' + 10, true
	default:
		return 0, false
	}
}
