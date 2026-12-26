package webui

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
)

func TestDistFSFromValidation(t *testing.T) {
	if got, ok := DistFSFrom(nil); ok || got != nil {
		t.Fatalf("expected (nil, false) for nil FS, got (%v, %v)", got, ok)
	}

	placeholderOnly := fstest.MapFS{
		".gitkeep": {Data: []byte("")},
	}
	if got, ok := DistFSFrom(placeholderOnly); ok || got != nil {
		t.Fatalf("expected (nil, false) for placeholder-only FS, got (%v, %v)", got, ok)
	}

	dirIndex := fstest.MapFS{
		"index.html": {Mode: fs.ModeDir | 0o755},
	}
	if got, ok := DistFSFrom(dirIndex); ok || got != nil {
		t.Fatalf("expected (nil, false) when index.html is a directory, got (%v, %v)", got, ok)
	}

	valid := fstest.MapFS{
		"index.html": {Data: []byte("<!doctype html><html></html>")},
	}
	if got, ok := DistFSFrom(valid); !ok || got == nil {
		t.Fatalf("expected valid FS when index.html file exists, got (%v, %v)", got, ok)
	}
}

func TestEmbeddedDistFSMatchesDiskState(t *testing.T) {
	_, diskErr := os.Stat(filepath.Join("dist", "index.html"))
	diskHasIndex := diskErr == nil

	sub, ok := EmbeddedDistFS()
	if diskHasIndex {
		if !ok || sub == nil {
			t.Fatalf("expected EmbeddedDistFS() to return (fs, true) when dist/index.html is synced")
		}
		raw, err := fs.ReadFile(sub, "index.html")
		if err != nil {
			t.Fatalf("read embedded index.html: %v", err)
		}
		lower := strings.ToLower(string(raw))
		if !strings.Contains(lower, "<html") && !strings.Contains(lower, "<!doctype") {
			t.Fatalf("embedded index.html does not look like HTML: %q", string(raw))
		}
	} else {
		if ok || sub != nil {
			t.Fatalf("expected EmbeddedDistFS() to return (nil, false) without dist/index.html, got (%v, %v)", sub, ok)
		}
	}
}
