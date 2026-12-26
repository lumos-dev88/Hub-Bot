package buildinfo

// Version is overridden at link time via -ldflags "-X .../internal/buildinfo.Version=...".
var Version = "0.1.0-dev"
