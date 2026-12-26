package gitclient

import (
	"fmt"
	"strings"
)

// BuildAddedFilePreview formats an untracked/newly added text file as a unified diff preview
// capped at maxBytes.
func BuildAddedFilePreview(relPath string, content string, maxBytes int) (string, bool) {
	lines := splitLinesKeep(content)
	var b strings.Builder
	b.WriteString(fmt.Sprintf("--- /dev/null\n+++ b/%s\n", relPath))
	if len(lines) > 0 {
		b.WriteString(fmt.Sprintf("@@ -0,0 +1,%d @@\n", len(lines)))
		for _, line := range lines {
			b.WriteByte('+')
			b.WriteString(line)
			b.WriteByte('\n')
			if maxBytes > 0 && b.Len() > maxBytes {
				return truncateUTF8(b.String(), maxBytes), true
			}
		}
	}
	if maxBytes > 0 && b.Len() > maxBytes {
		return truncateUTF8(b.String(), maxBytes), true
	}
	return b.String(), false
}

// BuildUnifiedDiff computes a concise unified diff between oldText and newText capped at maxBytes.
// Used by both the pure-Go go-git engine and snapshot mode when system git is unavailable.
func BuildUnifiedDiff(relPath, oldText, newText string, maxBytes int) (string, bool) {
	if oldText == "" && newText != "" {
		return BuildAddedFilePreview(relPath, newText, maxBytes)
	}
	oldLines := splitLinesKeep(oldText)
	newLines := splitLinesKeep(newText)

	var b strings.Builder
	if newText == "" && oldText != "" {
		b.WriteString(fmt.Sprintf("--- a/%s\n+++ /dev/null\n@@ -1,%d +0,0 @@\n", relPath, len(oldLines)))
		for _, line := range oldLines {
			b.WriteByte('-')
			b.WriteString(line)
			b.WriteByte('\n')
			if maxBytes > 0 && b.Len() > maxBytes {
				return truncateUTF8(b.String(), maxBytes), true
			}
		}
		return b.String(), false
	}

	b.WriteString(fmt.Sprintf("--- a/%s\n+++ b/%s\n", relPath, relPath))

	// Trim common prefix and suffix to keep diff hunks compact and O(changed^2).
	prefix := 0
	for prefix < len(oldLines) && prefix < len(newLines) && oldLines[prefix] == newLines[prefix] {
		prefix++
	}
	suffix := 0
	for suffix < len(oldLines)-prefix && suffix < len(newLines)-prefix &&
		oldLines[len(oldLines)-1-suffix] == newLines[len(newLines)-1-suffix] {
		suffix++
	}

	if prefix == len(oldLines) && prefix == len(newLines) {
		return "", false
	}

	ctxBefore := 3
	if prefix < ctxBefore {
		ctxBefore = prefix
	}
	ctxAfter := 3
	if suffix < ctxAfter {
		ctxAfter = suffix
	}

	oldStart := prefix - ctxBefore
	oldEnd := len(oldLines) - suffix + ctxAfter
	newStart := prefix - ctxBefore
	newEnd := len(newLines) - suffix + ctxAfter

	b.WriteString(fmt.Sprintf("@@ -%d,%d +%d,%d @@\n", oldStart+1, oldEnd-oldStart, newStart+1, newEnd-newStart))

	for i := oldStart; i < prefix; i++ {
		b.WriteByte(' ')
		b.WriteString(oldLines[i])
		b.WriteByte('\n')
	}

	midOld := oldLines[prefix : len(oldLines)-suffix]
	midNew := newLines[prefix : len(newLines)-suffix]

	// Use LCS for reasonably sized changed blocks; fall back to block replace if huge.
	if len(midOld)*len(midNew) <= 200_000 {
		writeLCSDiff(&b, midOld, midNew, maxBytes)
	} else {
		for _, line := range midOld {
			b.WriteByte('-')
			b.WriteString(line)
			b.WriteByte('\n')
			if maxBytes > 0 && b.Len() > maxBytes {
				return truncateUTF8(b.String(), maxBytes), true
			}
		}
		for _, line := range midNew {
			b.WriteByte('+')
			b.WriteString(line)
			b.WriteByte('\n')
			if maxBytes > 0 && b.Len() > maxBytes {
				return truncateUTF8(b.String(), maxBytes), true
			}
		}
	}

	if maxBytes > 0 && b.Len() > maxBytes {
		return truncateUTF8(b.String(), maxBytes), true
	}

	for i := len(oldLines) - suffix; i < oldEnd; i++ {
		b.WriteByte(' ')
		b.WriteString(oldLines[i])
		b.WriteByte('\n')
		if maxBytes > 0 && b.Len() > maxBytes {
			return truncateUTF8(b.String(), maxBytes), true
		}
	}

	if maxBytes > 0 && b.Len() > maxBytes {
		return truncateUTF8(b.String(), maxBytes), true
	}
	return b.String(), false
}

func writeLCSDiff(b *strings.Builder, a, c []string, maxBytes int) {
	m, n := len(a), len(c)
	dp := make([][]int, m+1)
	for i := range dp {
		dp[i] = make([]int, n+1)
	}
	for i := m - 1; i >= 0; i-- {
		for j := n - 1; j >= 0; j-- {
			if a[i] == c[j] {
				dp[i][j] = dp[i+1][j+1] + 1
			} else if dp[i+1][j] >= dp[i][j+1] {
				dp[i][j] = dp[i+1][j]
			} else {
				dp[i][j] = dp[i][j+1]
			}
		}
	}
	i, j := 0, 0
	for i < m || j < n {
		if maxBytes > 0 && b.Len() > maxBytes {
			return
		}
		if i < m && j < n && a[i] == c[j] {
			b.WriteByte(' ')
			b.WriteString(a[i])
			b.WriteByte('\n')
			i++
			j++
		} else if i < m && (j == n || dp[i+1][j] >= dp[i][j+1]) {
			b.WriteByte('-')
			b.WriteString(a[i])
			b.WriteByte('\n')
			i++
		} else {
			b.WriteByte('+')
			b.WriteString(c[j])
			b.WriteByte('\n')
			j++
		}
	}
}

func splitLinesKeep(s string) []string {
	if s == "" {
		return nil
	}
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.TrimSuffix(s, "\n")
	if s == "" {
		return nil
	}
	return strings.Split(s, "\n")
}

func truncateUTF8(s string, maxBytes int) string {
	if maxBytes <= 0 || len(s) <= maxBytes {
		return s
	}
	cut := maxBytes
	for cut > 0 && (s[cut]&0xC0) == 0x80 {
		cut--
	}
	return s[:cut]
}
