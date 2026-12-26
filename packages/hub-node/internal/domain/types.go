package domain

import (
	"bytes"
	"encoding/json"
	"strings"
)

// FrameworkID identifies supported ACP / custom agent frameworks on the edge node.
type FrameworkID string

const (
	FrameworkAntigravity FrameworkID = "antigravity"
	FrameworkOpenCode    FrameworkID = "opencode"
	FrameworkCustom      FrameworkID = "custom"
)

func (f FrameworkID) Valid() bool {
	switch f {
	case FrameworkAntigravity, FrameworkOpenCode, FrameworkCustom:
		return true
	default:
		return false
	}
}

// BotStatus represents the lifecycle state of a single edge Bot runtime.
type BotStatus string

const (
	BotStatusStopped  BotStatus = "stopped"
	BotStatusStarting BotStatus = "starting"
	BotStatusRunning  BotStatus = "running"
	BotStatusError    BotStatus = "error"
)

// UplinkStatus represents the federation WSS connection state.
type UplinkStatus string

const (
	UplinkStatusDisabled     UplinkStatus = "disabled"
	UplinkStatusConnecting   UplinkStatus = "connecting"
	UplinkStatusConnected    UplinkStatus = "connected"
	UplinkStatusReconnecting UplinkStatus = "reconnecting"
	UplinkStatusError        UplinkStatus = "error"
)

// LogLevel represents structured log severity.
type LogLevel string

const (
	LogDebug LogLevel = "debug"
	LogInfo  LogLevel = "info"
	LogWarn  LogLevel = "warn"
	LogError LogLevel = "error"
)

// NodeMcpHeader represents an HTTP header passed to a local/remote MCP server.
type NodeMcpHeader struct {
	Name  string `json:"name" yaml:"name"`
	Value string `json:"value" yaml:"value"`
}

// NodeMcpServerSpec configures an MCP server attached to a Bot session.
type NodeMcpServerSpec struct {
	Name    string          `json:"name" yaml:"name"`
	URL     string          `json:"url" yaml:"url"`
	Headers []NodeMcpHeader `json:"headers,omitempty" yaml:"headers,omitempty"`
}

// NodeBotRecord is the persisted configuration of a Bot on this edge node.
type NodeBotRecord struct {
	ID              string              `json:"id" yaml:"id"`
	Name            string              `json:"name" yaml:"name"`
	Description     string              `json:"description" yaml:"description"`
	Framework       FrameworkID         `json:"framework" yaml:"framework"`
	Command         string              `json:"command,omitempty" yaml:"command,omitempty"`
	Args            []string            `json:"args,omitempty" yaml:"args,omitempty"`
	WorkingDir      string              `json:"workingDir" yaml:"workingDir"`
	Model           string              `json:"model,omitempty" yaml:"model,omitempty"`
	SkipPermissions *bool               `json:"skipPermissions,omitempty" yaml:"skipPermissions,omitempty"`
	Enabled         bool                `json:"enabled" yaml:"enabled"`
	MCPServers      []NodeMcpServerSpec `json:"mcpServers,omitempty" yaml:"mcpServers,omitempty"`
	CreatedAt       string              `json:"createdAt" yaml:"createdAt"`
	UpdatedAt       string              `json:"updatedAt" yaml:"updatedAt"`
}

// EffectiveSkipPermissions returns whether ACP permission requests are auto-approved.
// Headless edge Bots default to true when unset unless explicitly configured to false.
func (r NodeBotRecord) EffectiveSkipPermissions() bool {
	if r.SkipPermissions == nil {
		return true
	}
	return *r.SkipPermissions
}

// BotModelOption describes a model reported by an AgentRunner.
type BotModelOption struct {
	ModelID string `json:"modelId"`
	Name    string `json:"name"`
}

// NodeBotRuntime is the live runtime snapshot of a Bot.
type NodeBotRuntime struct {
	Status          BotStatus        `json:"status"`
	ActiveTurns     int              `json:"activeTurns"`
	PID             int              `json:"pid,omitempty"`
	SessionID       string           `json:"sessionId,omitempty"`
	CurrentModelID  string           `json:"currentModelId,omitempty"`
	AvailableModels []BotModelOption `json:"availableModels,omitempty"`
	GitBranch       string           `json:"gitBranch,omitempty"`
	GitDirtyCount   *int             `json:"gitDirtyCount,omitempty"`
	LastError       string           `json:"lastError,omitempty"`
	UpdatedAt       string           `json:"updatedAt"`
}

// NodeBotView combines persisted Bot record and live runtime state.
type NodeBotView struct {
	Bot     NodeBotRecord  `json:"bot"`
	Runtime NodeBotRuntime `json:"runtime"`
}

// NodeChatTool tracks tool call status inside a persisted assistant message.
type NodeChatTool struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Status string `json:"status"` // "running" | "done" | "error"
}

// NodeChatMessage is a single persisted message in bots/<id>/messages.jsonl.
type NodeChatMessage struct {
	ID        string         `json:"id"`
	BotID     string         `json:"botId"`
	Role      string         `json:"role"` // "user" | "bot" | "system"
	Text      string         `json:"text"`
	Reasoning string         `json:"reasoning,omitempty"`
	Tools     []NodeChatTool `json:"tools,omitempty"`
	Status    string         `json:"status,omitempty"` // "done" | "interrupted" | "error"
	TS        string         `json:"ts"`
}

// NodeLogEntry is a structured log entry exposed via REST /api/logs and WS node_event.
type NodeLogEntry struct {
	ID      string   `json:"id"`
	TS      string   `json:"ts"`
	Level   LogLevel `json:"level"`
	Module  string   `json:"module"`
	BotID   string   `json:"botId,omitempty"`
	Message string   `json:"message"`
}

// HubUplinkConfig is the persisted secret-bearing uplink config in node.yaml.
type HubUplinkConfig struct {
	Enabled   bool   `yaml:"enabled" json:"enabled"`
	HubURL    string `yaml:"hubUrl" json:"hubUrl"`
	NodeToken string `yaml:"nodeToken,omitempty" json:"nodeToken,omitempty"`
}

// NodeConfig is persisted in <dataDir>/node.yaml (0600).
type NodeConfig struct {
	NodeID    string          `yaml:"nodeId" json:"nodeId"`
	Name      string          `yaml:"name" json:"name"`
	HubUplink HubUplinkConfig `yaml:"hubUplink" json:"hubUplink"`
}

// HubUplinkView is the sanitized public view of uplink config + live status (never leaks raw token).
type HubUplinkView struct {
	Enabled          bool         `json:"enabled"`
	HubURL           string       `json:"hubUrl"`
	HasNodeToken     bool         `json:"hasNodeToken"`
	NodeTokenPreview string       `json:"nodeTokenPreview,omitempty"`
	Status           UplinkStatus `json:"status"`
	LastError        string       `json:"lastError,omitempty"`
	LastConnectedAt  string       `json:"lastConnectedAt,omitempty"`
	LastPongAt       string       `json:"lastPongAt,omitempty"`
	DroppedFrames    int64        `json:"droppedFrames"`
}

// DetectedFramework reports local ACP CLI availability.
type DetectedFramework struct {
	ID           FrameworkID `json:"id"`
	Label        string      `json:"label"`
	Command      string      `json:"command"`
	Args         []string    `json:"args"`
	Available    bool        `json:"available"`
	ResolvedPath string      `json:"resolvedPath,omitempty"`
}

// NodeBotStats summarizes bot counts on the node.
type NodeBotStats struct {
	Total   int `json:"total"`
	Running int `json:"running"`
}

// GitEngineInfo describes the active Git execution engine on this edge node.
type GitEngineInfo struct {
	Mode            string `json:"mode"` // "system" | "builtin"
	SystemAvailable bool   `json:"systemAvailable"`
	Version         string `json:"version,omitempty"`
}

// NodeInfo is returned by GET /api/node/info and PUT /api/node/config.
type NodeInfo struct {
	NodeID             string              `json:"nodeId"`
	Name               string              `json:"name"`
	Hostname           string              `json:"hostname"`
	OS                 string              `json:"os"`
	Arch               string              `json:"arch"`
	Version            string              `json:"version"`
	ListenAddr         string              `json:"listenAddr"`
	DataDir            string              `json:"dataDir"`
	UptimeSec          int64               `json:"uptimeSec"`
	BotStats           NodeBotStats        `json:"botStats"`
	HubUplink          HubUplinkView       `json:"hubUplink"`
	DetectedFrameworks []DetectedFramework `json:"detectedFrameworks"`
	GitEngine          *GitEngineInfo      `json:"gitEngine,omitempty"`
}

// HealthInfo is returned by GET /health.
type HealthInfo struct {
	Status    string `json:"status"`
	Version   string `json:"version"`
	NodeID    string `json:"nodeId"`
	Hostname  string `json:"hostname"`
	OS        string `json:"os"`
	Arch      string `json:"arch"`
	UptimeSec int64  `json:"uptimeSec"`
}

// OptionalString distinguishes omitted JSON fields from null and string values.
type OptionalString struct {
	Set   bool
	Null  bool
	Value string
}

func (o *OptionalString) UnmarshalJSON(data []byte) error {
	o.Set = true
	trimmed := bytes.TrimSpace(data)
	if bytes.Equal(trimmed, []byte("null")) {
		o.Null = true
		o.Value = ""
		return nil
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err != nil {
		return err
	}
	o.Null = false
	o.Value = s
	return nil
}

// NodeConfigPatch is the body of PUT /api/node/config.
type NodeConfigPatch struct {
	Name      *string         `json:"name,omitempty"`
	HubUplink *HubUplinkPatch `json:"hubUplink,omitempty"`
}

// HubUplinkPatch updates hub uplink configuration.
type HubUplinkPatch struct {
	Enabled   *bool          `json:"enabled,omitempty"`
	HubURL    *string        `json:"hubUrl,omitempty"`
	NodeToken OptionalString `json:"nodeToken"`
}

// CreateBotRequest is the body of POST /api/bots.
type CreateBotRequest struct {
	Name            string              `json:"name"`
	Description     string              `json:"description,omitempty"`
	Framework       FrameworkID         `json:"framework"`
	Command         string              `json:"command,omitempty"`
	Args            []string            `json:"args,omitempty"`
	WorkingDir      string              `json:"workingDir"`
	Model           string              `json:"model,omitempty"`
	SkipPermissions *bool               `json:"skipPermissions,omitempty"`
	Enabled         *bool               `json:"enabled,omitempty"`
	MCPServers      []NodeMcpServerSpec `json:"mcpServers,omitempty"`
}

// UpdateBotRequest is the body of PATCH /api/bots/:id.
type UpdateBotRequest struct {
	Name            *string              `json:"name,omitempty"`
	Description     *string              `json:"description,omitempty"`
	Framework       *FrameworkID         `json:"framework,omitempty"`
	Command         *string              `json:"command,omitempty"`
	Args            *[]string            `json:"args,omitempty"`
	WorkingDir      *string              `json:"workingDir,omitempty"`
	Model           *string              `json:"model,omitempty"`
	SkipPermissions *bool                `json:"skipPermissions,omitempty"`
	Enabled         *bool                `json:"enabled,omitempty"`
	MCPServers      *[]NodeMcpServerSpec `json:"mcpServers,omitempty"`
}

// NodeEvent is broadcast inside WS node_event frames.
type NodeEvent struct {
	Type  string        `json:"type"` // "node_updated" | "bot_updated" | "log_entry"
	TS    string        `json:"ts"`
	BotID string        `json:"botId,omitempty"`
	Bot   *NodeBotView  `json:"bot,omitempty"`
	Log   *NodeLogEntry `json:"log,omitempty"`
}

// BotStreamEvent is broadcast inside WS bot_event frames.
type BotStreamEvent struct {
	Type        string `json:"type"` // "connected" | "turn_start" | "delta" | "reasoning_delta" | "tool_start" | "tool_end" | "turn_end" | "error"
	TurnID      string `json:"turnId,omitempty"`
	Text        string `json:"text,omitempty"`
	ToolID      string `json:"toolId,omitempty"`
	ToolName    string `json:"toolName,omitempty"`
	OK          *bool  `json:"ok,omitempty"`
	Message     string `json:"message,omitempty"`
	Status      string `json:"status,omitempty"`
	ActiveTurns *int   `json:"activeTurns,omitempty"`
	TS          string `json:"ts"`
}

// ChangedFileEntry represents a single changed file in inspect_changes.
type ChangedFileEntry struct {
	Path      string `json:"path"`
	Status    string `json:"status"` // "added" | "modified" | "deleted" | "untracked" | "renamed"
	SizeBytes int64  `json:"sizeBytes,omitempty"`
	Binary    bool   `json:"binary,omitempty"`
}

// InspectChangesRequest configures inspect_changes RPC / local REST.
type InspectChangesRequest struct {
	Path            string `json:"path,omitempty"`
	RefreshBaseline bool   `json:"refreshBaseline,omitempty"`
}

// InspectChangesResult is returned by inspect_changes.
type InspectChangesResult struct {
	BotID          string             `json:"botId"`
	WorkingDir     string             `json:"workingDir"`
	Mode           string             `json:"mode"` // "git" | "snapshot"
	GitEngine      GitEngineInfo      `json:"gitEngine"`
	Branch         string             `json:"branch,omitempty"`
	BehindCount    int                `json:"behindCount,omitempty"`
	AheadCount     int                `json:"aheadCount,omitempty"`
	TrackingRemote string             `json:"trackingRemote,omitempty"`
	BaseTime       string             `json:"baseTime,omitempty"`
	Files          []ChangedFileEntry `json:"files"`
	TotalFiles     int                `json:"totalFiles"`
	SkippedCount   int                `json:"skippedCount,omitempty"`
	SelectedPath   string             `json:"selectedPath,omitempty"`
	Diff           string             `json:"diff,omitempty"`
	Binary         bool               `json:"binary,omitempty"`
	Truncated      bool               `json:"truncated,omitempty"`
}

// FileEntry describes a file or directory returned by list_files.
type FileEntry struct {
	Path      string `json:"path"`
	Name      string `json:"name"`
	IsDir     bool   `json:"isDir"`
	SizeBytes int64  `json:"sizeBytes"`
}

// ListFilesResult is returned by list_files.
type ListFilesResult struct {
	BotID     string      `json:"botId"`
	Root      string      `json:"root"`
	Entries   []FileEntry `json:"entries"`
	Truncated bool        `json:"truncated"`
}

// ReadFileResult is returned by read_file.
type ReadFileResult struct {
	BotID      string `json:"botId"`
	Path       string `json:"path"`
	Content    string `json:"content"`
	TotalLines int    `json:"totalLines"`
	StartLine  int    `json:"startLine"`
	EndLine    int    `json:"endLine"`
	Truncated  bool   `json:"truncated"`
	Binary     bool   `json:"binary"`
}

// GrepMatch describes a single line match returned by grep_files.
type GrepMatch struct {
	Path string `json:"path"`
	Line int    `json:"line"`
	Text string `json:"text"`
}

// GrepFilesResult is returned by grep_files.
type GrepFilesResult struct {
	BotID     string      `json:"botId"`
	Query     string      `json:"query"`
	Matches   []GrepMatch `json:"matches"`
	Truncated bool        `json:"truncated"`
}

// GitSyncRequest is the payload of git_sync RPC.
type GitSyncRequest struct {
	RepoURL        string `json:"repoUrl"`
	Branch         string `json:"branch,omitempty"`
	RemoteName     string `json:"remoteName,omitempty"`
	FFOnly         *bool  `json:"ffOnly,omitempty"`
	CheckoutBranch string `json:"checkoutBranch,omitempty"`
}

// GitSyncResult is returned by git_sync RPC.
type GitSyncResult struct {
	BotID           string `json:"botId"`
	Engine          string `json:"engine"` // "system" | "builtin"
	RemoteName      string `json:"remoteName"`
	Branch          string `json:"branch"`
	HeadCommit      string `json:"headCommit,omitempty"`
	Synced          bool   `json:"synced"`
	FastForwarded   bool   `json:"fastForwarded,omitempty"`
	DirtySkippedFF  bool   `json:"dirtySkippedFf,omitempty"`
	SuggestedBranch string `json:"suggestedBranch,omitempty"`
	DirtyHint       string `json:"dirtyHint,omitempty"`
	BehindCount     int    `json:"behindCount,omitempty"`
	AheadCount      int    `json:"aheadCount,omitempty"`
}

// DoctorCheckStatus represents the health status of a single doctor check.
type DoctorCheckStatus string

const (
	DoctorStatusOK    DoctorCheckStatus = "ok"
	DoctorStatusWarn  DoctorCheckStatus = "warn"
	DoctorStatusError DoctorCheckStatus = "error"
)

// DoctorCheckItem is a single sanitized diagnostic check entry shared across center and edge.
type DoctorCheckItem struct {
	ID         string            `json:"id"`
	Label      string            `json:"label"`
	Status     DoctorCheckStatus `json:"status"`
	Summary    string            `json:"summary"`
	Detail     string            `json:"detail,omitempty"`
	Fixable    bool              `json:"fixable,omitempty"`
	Suggestion string            `json:"suggestion,omitempty"`
}

// DoctorSummary aggregates check counts for a DoctorReport.
type DoctorSummary struct {
	Status  DoctorCheckStatus `json:"status"`
	OK      int               `json:"ok"`
	Warn    int               `json:"warn"`
	Error   int               `json:"error"`
	Fixable int               `json:"fixable"`
}

// NodeDoctorReport is returned by GET /api/node/diagnostics and `hub-node doctor --json`.
type NodeDoctorReport struct {
	GeneratedAt string            `json:"generatedAt"`
	NodeID      string            `json:"nodeId"`
	Name        string            `json:"name"`
	Version     string            `json:"version"`
	OS          string            `json:"os"`
	Arch        string            `json:"arch"`
	Summary     DoctorSummary     `json:"summary"`
	Checks      []DoctorCheckItem `json:"checks"`
}

// GitPushBranchRequest is the payload of git_push_branch RPC.
type GitPushBranchRequest struct {
	RepoURL       string `json:"repoUrl"`
	Branch        string `json:"branch,omitempty"`
	CommitMessage string `json:"commitMessage,omitempty"`
	RemoteName    string `json:"remoteName,omitempty"`
}

// GitPushBranchResult is returned by git_push_branch RPC.
type GitPushBranchResult struct {
	BotID          string   `json:"botId"`
	Engine         string   `json:"engine"` // "system" | "builtin"
	RemoteName     string   `json:"remoteName"`
	Branch         string   `json:"branch"`
	CommitHash     string   `json:"commitHash"`
	Pushed         bool     `json:"pushed"`
	FilesCommitted int      `json:"filesCommitted"`
	SkippedFiles   []string `json:"skippedFiles,omitempty"`
}

// MaskToken produces a non-reversible masked preview of a secret token.
func MaskToken(token string) string {
	trimmed := strings.TrimSpace(token)
	if trimmed == "" {
		return ""
	}
	if idx := strings.IndexByte(trimmed, '_'); idx > 0 && idx <= 6 {
		return trimmed[:idx+1] + "***"
	}
	if len(trimmed) <= 4 {
		return "***"
	}
	return trimmed[:3] + "***"
}
