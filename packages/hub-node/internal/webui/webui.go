package webui

import (
	"embed"
	"io/fs"
)

//go:embed all:dist
var rawFS embed.FS

// EmbeddedDistFS returns the embedded hub-node-web dist filesystem when a non-directory
// index.html has been synced into internal/webui/dist before building.
// When only the .gitkeep placeholder is present, it returns (nil, false).
func EmbeddedDistFS() (fs.FS, bool) {
	sub, err := fs.Sub(rawFS, "dist")
	if err != nil {
		return nil, false
	}
	return DistFSFrom(sub)
}

// DistFSFrom validates that candidate contains a non-directory index.html entry.
func DistFSFrom(candidate fs.FS) (fs.FS, bool) {
	if candidate == nil {
		return nil, false
	}
	info, err := fs.Stat(candidate, "index.html")
	if err != nil || info.IsDir() {
		return nil, false
	}
	return candidate, true
}
