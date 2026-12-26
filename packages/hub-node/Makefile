SHELL := /bin/bash
.SHELLFLAGS := -euo pipefail -c

MAIN := ./cmd/hub-node
BIN_NAME := hub-node
DIST_DIR := ./dist
WEB_SRC_DIR := ../hub-node-web
EMBED_DIST_DIR := ./internal/webui/dist
VERSION ?= $(patsubst v%,%,$(shell v="$$(git log -n 1 --abbrev=7 --format=%h -- . ../hub-node-web 2>/dev/null)"; if [ -n "$$v" ]; then echo "$$v"; else git describe --tags --always 2>/dev/null || echo 0.1.0-dev; fi))
VERSION_LDFLAGS := -X github.com/lumos-dev88/hub-bot/packages/hub-node/internal/buildinfo.Version=$(VERSION)

.PHONY: sync-web build test test-race vet release release-linux-amd64 release-linux-arm64 release-darwin-arm64 release-windows-amd64 clean

sync-web:
	@cd "$(WEB_SRC_DIR)" && bun run build
	@mkdir -p "$(EMBED_DIST_DIR)"
	@find "$(EMBED_DIST_DIR)" -mindepth 1 -maxdepth 1 ! -name '.gitkeep' -exec rm -rf {} +
	@cp -R "$(WEB_SRC_DIR)/dist/." "$(EMBED_DIST_DIR)/"

build:
	@mkdir -p "$(DIST_DIR)"
	CGO_ENABLED=0 go build -trimpath -ldflags "-s -w $(VERSION_LDFLAGS)" -o "$(DIST_DIR)/$(BIN_NAME)" $(MAIN)

test:
	go test ./...

test-race:
	go test -race -count=1 ./...

vet:
	go vet ./...

release: release-linux-amd64 release-linux-arm64 release-darwin-arm64 release-windows-amd64

release-linux-amd64: sync-web
	@mkdir -p "$(DIST_DIR)"
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags "-s -w $(VERSION_LDFLAGS)" -o "$(DIST_DIR)/$(BIN_NAME)-linux-amd64" $(MAIN)

release-linux-arm64: sync-web
	@mkdir -p "$(DIST_DIR)"
	CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -ldflags "-s -w $(VERSION_LDFLAGS)" -o "$(DIST_DIR)/$(BIN_NAME)-linux-arm64" $(MAIN)

release-darwin-arm64: sync-web
	@mkdir -p "$(DIST_DIR)"
	CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build -trimpath -ldflags "-s -w $(VERSION_LDFLAGS)" -o "$(DIST_DIR)/$(BIN_NAME)-darwin-arm64" $(MAIN)

release-windows-amd64: sync-web
	@mkdir -p "$(DIST_DIR)"
	CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -ldflags "-s -w $(VERSION_LDFLAGS)" -o "$(DIST_DIR)/$(BIN_NAME)-windows-amd64.exe" $(MAIN)

clean:
	rm -rf "$(DIST_DIR)"
	@if [ -d "$(EMBED_DIST_DIR)" ]; then find "$(EMBED_DIST_DIR)" -mindepth 1 -maxdepth 1 ! -name '.gitkeep' -exec rm -rf {} +; fi
