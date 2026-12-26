SHELL := /bin/bash
.SHELLFLAGS := -euo pipefail -c

MAIN := ./cmd/hub-node
BIN_NAME := hub-node
DIST_DIR := ./dist
VERSION ?= $(patsubst v%,%,$(shell git describe --tags --always 2>/dev/null || echo 0.1.0-dev))
VERSION_LDFLAGS := -X github.com/lumos-dev88/hub-bot/packages/hub-node/internal/buildinfo.Version=$(VERSION)

.PHONY: build test test-race vet release release-linux-amd64 release-linux-arm64 release-darwin-arm64 release-windows-amd64 clean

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

release-linux-amd64:
	@mkdir -p "$(DIST_DIR)"
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags "-s -w $(VERSION_LDFLAGS)" -o "$(DIST_DIR)/$(BIN_NAME)-linux-amd64" $(MAIN)

release-linux-arm64:
	@mkdir -p "$(DIST_DIR)"
	CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -ldflags "-s -w $(VERSION_LDFLAGS)" -o "$(DIST_DIR)/$(BIN_NAME)-linux-arm64" $(MAIN)

release-darwin-arm64:
	@mkdir -p "$(DIST_DIR)"
	CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build -trimpath -ldflags "-s -w $(VERSION_LDFLAGS)" -o "$(DIST_DIR)/$(BIN_NAME)-darwin-arm64" $(MAIN)

release-windows-amd64:
	@mkdir -p "$(DIST_DIR)"
	CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -ldflags "-s -w $(VERSION_LDFLAGS)" -o "$(DIST_DIR)/$(BIN_NAME)-windows-amd64.exe" $(MAIN)

clean:
	rm -rf "$(DIST_DIR)"
