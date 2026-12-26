package domain

import "context"

// RunnerStartOptions contains all parameters needed to launch an AgentRunner instance.
type RunnerStartOptions struct {
	BotID           string
	Framework       FrameworkID
	Command         string
	Args            []string
	WorkingDir      string
	Model           string
	ResumeSessionID string
	MCPServers      []NodeMcpServerSpec
	SkipPermissions bool
	Log             func(level LogLevel, msg string)
}

// RunnerHealth captures the live health and capabilities of an AgentRunner.
type RunnerHealth struct {
	OK              bool
	Status          BotStatus
	PID             int
	SessionID       string
	CurrentModelID  string
	AvailableModels []BotModelOption
	LastError       string
}

// PromptInput carries a user turn prompt into an AgentRunner.
type PromptInput struct {
	TurnID string
	Text   string
}

// PromptResult is returned when a turn finishes.
type PromptResult struct {
	FinalText  string
	SessionID  string
	StopReason string
}

// AgentEvent is a normalized streaming event emitted by an AgentRunner during a turn.
type AgentEvent struct {
	Type     string // "delta" | "reasoning_delta" | "tool_start" | "tool_end" | "models_updated" | "error"
	Text     string
	ToolID   string
	ToolName string
	OK       bool
	Message  string
}

// AgentRunner is the hexagonal Port interface abstracting the underlying Agent protocol/framework.
// Phase 1 provides the standard ACP v1 stdio adapter; future self-developed Agent runtimes can
// implement this interface without modifying runtime orchestration or HTTP/WS surfaces.
type AgentRunner interface {
	Framework() FrameworkID
	Start(ctx context.Context, opts RunnerStartOptions) error
	Stop(ctx context.Context) error
	Health() RunnerHealth
	SendPrompt(ctx context.Context, input PromptInput, onEvent func(AgentEvent)) (PromptResult, error)
	Interrupt(ctx context.Context) error
	SetModel(ctx context.Context, modelID string) error
}

// RunnerFactory creates an AgentRunner for a Bot configuration.
type RunnerFactory func(bot NodeBotRecord) (AgentRunner, error)
