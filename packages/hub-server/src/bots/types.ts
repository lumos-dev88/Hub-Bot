/**
 * Hub-Bot — Multi-Bot Core Domain Types
 *
 * Each Bot is an isolated unit:
 *   1 identity + Multi-Project workspaces + 1 Agent Framework adapter +
 *   N dedicated per-Bot channel instances (WeChat / DingTalk / Feishu / DevTailor).
 */

export type AgentFrameworkId = "antigravity" | "claude-code" | "codex" | "custom";

export type BotChannelType = "wechat" | "dingtalk" | "feishu" | "devtailor";

export const DEFAULT_WORKSPACE_ID = "ws-default";

export interface WorkspaceRecord {
  id: string;
  name: string;
  description: string;
  rootDir?: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceDraftInput {
  name: string;
  description?: string;
  rootDir?: string;
}

export interface WorkspaceSummary {
  workspace: WorkspaceRecord;
  botCount: number;
  runningBotCount: number;
  unreadMailCount: number;
}

/**
 * Three-Tier Hierarchical Swarm Role:
 *   - `leader` (L1 领导人): Global orchestrator; can dynamically recruit/assign `lead` & `worker` bots
 *   - `lead`   (L2 负责人): Domain lead; decomposes goals, assigns tasks to team `worker`s, reports to `leader`
 *   - `worker` (L3 员工):   Specialist staff; executes scoped/global work and reports via async mailbox
 */
export type BotRoleTier = "leader" | "lead" | "worker";

export type MailboxMessageKind = "assign" | "report" | "ask" | "notice";

export interface BotMailboxMessage {
  id: string;
  ts: string;
  fromBotId: string;
  fromBotName: string;
  fromTier: BotRoleTier | "human";
  toBotId: string;
  toBotName: string;
  kind: MailboxMessageKind;
  subject: string;
  body: string;
  taskId?: string;
  guidedDirs?: string[];
  hopCount: number;
  status: "unread" | "read";
  readAt?: string;
}

export type SwarmTaskStatus = "pending" | "in_progress" | "review" | "completed" | "blocked";

export interface SwarmTaskRecord {
  id: string;
  workspaceId: string;
  title: string;
  description: string;
  acceptance?: string;
  status: SwarmTaskStatus;
  creatorBotId: string;
  creatorBotName: string;
  assigneeBotId: string;
  assigneeBotName: string;
  parentTaskId?: string;
  guidedDirs?: string[];
  resultSummary?: string;
  wakeHopsUsed: number;
  createdAt: string;
  updatedAt: string;
}

export interface BotFrameworkConfig {
  model?: string;
  workingDir?: string;
  skipPermissions?: boolean;
  approvalMode?: "ask" | "auto";
  endpointOrCommand?: string;
}

export interface BotModelOption {
  modelId: string;
  name: string;
}

export interface BotProjectRecord {
  id: string;
  name: string;
  workingDir: string;
  /** @deprecated Legacy per-project session handle; unified per-Bot session lives in `<botId>/session.json`. */
  sessionId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface BotWorkspaceState {
  projects: BotProjectRecord[];
  /** Multi-select folder IDs authorized for editing in the current scope (0..N). */
  selectedProjectIds: string[];
  /** Primary folder ID for backward compatibility (`selectedProjectIds[0] ?? projects[0]?.id ?? "default"`). */
  activeProjectId: string;
}

export interface BotBlackboardEntry {
  workspaceId: string;
  key: string;
  title: string;
  content: string;
  authorBotId: string;
  authorBotName: string;
  scopedDirs?: string[];
  updatedAt: string;
}

export interface BotCollabSummary {
  direction: "outbound" | "inbound";
  peerBotId: string;
  peerBotName: string;
  mode: "consult" | "delegate_edit";
  goal: string;
  scopedDirs: string[];
  status: "done" | "error";
  durationMs?: number;
}

export interface BotRecord {
  id: string;
  workspaceId: string;
  name: string;
  description: string;
  tier: BotRoleTier;
  roleTitle?: string;
  reportsTo?: string;
  framework: AgentFrameworkId;
  frameworkConfig: BotFrameworkConfig;
  enabled: boolean;
  avatarSeed: number;
  avatarShape: string;
  createdAt: string;
  updatedAt: string;
}

export interface DevTailorDeviceSummary {
  tokenId: string;
  label: string;
  pairedAt: string;
  lastUsedAt?: string;
}

export interface BotChannelSummary {
  type: BotChannelType;
  configured: boolean;
  connected: boolean;
  status: "online" | "offline" | "unconfigured" | "error";
  summary: string;
  lastError?: string;
  allowlist?: string[];
  pairedDevices?: DevTailorDeviceSummary[];
}

export interface BotRuntimeView {
  bot: BotRecord;
  runtime: {
    status: "running" | "stopped" | "starting" | "error";
    sessionId?: string;
    lastError?: string;
    activeTurns: number;
    currentModelId?: string;
    availableModels?: BotModelOption[];
    lockedWriteDirs?: string[];
    unreadMailCount?: number;
  };
  projects: BotProjectRecord[];
  selectedProjectIds: string[];
  selectedDirs: string[];
  activeProjectId: string;
  channels: BotChannelSummary[];
}

export interface BotDraftInput {
  workspaceId?: string;
  name: string;
  description?: string;
  tier?: BotRoleTier;
  roleTitle?: string;
  reportsTo?: string;
  framework: AgentFrameworkId;
  frameworkConfig?: BotFrameworkConfig;
  avatarSeed?: number;
  avatarShape?: string;
  enabled?: boolean;
}

// ── Agent Adapter Contract ──────────────────────────────────────────────────

export interface AcpHttpMcpServer {
  type: "http";
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

export interface AdapterStartContext {
  botId: string;
  workingDir: string;
  config: BotFrameworkConfig;
  resumeSessionId?: string;
  mcpServers?: AcpHttpMcpServer[];
  log: (msg: string) => void;
  logError: (msg: string) => void;
}

export interface AdapterHealth {
  ok: boolean;
  status: "running" | "stopped" | "starting" | "error";
  sessionId?: string;
  lastError?: string;
  currentModelId?: string;
  availableModels?: BotModelOption[];
}

export interface PromptInput {
  text: string;
  sender?: string;
  channel?: string;
  primaryWorkingDir?: string;
  editableDirs?: string[];
  readOnlyScope?: boolean;
}

export interface PromptResult {
  finalText: string;
  sessionId?: string;
  stopReason?: string;
}

export type NormalizedAgentEvent =
  | { type: "delta"; text: string }
  | { type: "reasoning_delta"; text: string }
  | { type: "tool_start"; toolId: string; name: string }
  | { type: "tool_end"; toolId: string; ok: boolean; durationMs?: number }
  | { type: "approval_request"; requestId: string; toolName: string; summary: string }
  | { type: "done"; finalText: string; sessionId?: string }
  | { type: "error"; code: string; message: string };

export interface BotAgentAdapter {
  readonly framework: AgentFrameworkId;
  start(ctx: AdapterStartContext): Promise<void>;
  stop(): Promise<void>;
  health(): AdapterHealth;
  sendPrompt(input: PromptInput, onEvent?: (ev: NormalizedAgentEvent) => void): Promise<PromptResult>;
  interrupt(): Promise<void>;
  setModel?(modelId: string): Promise<void>;
  switchSession?(opts: { cwd: string; resumeSessionId?: string; model?: string }): Promise<{ sessionId?: string }>;
}

// ── Per-Bot Channel Credential & Pairing Records ────────────────────────────

export interface DevTailorTokenRecord {
  tokenId: string;
  tokenHash: string;
  label: string;
  pairedAt: string;
  lastUsedAt?: string;
}

export interface WechatBotAccount {
  token: string;
  baseUrl: string;
  accountId: string;
  userId: string;
  savedAt: string;
}

export interface DingTalkBotCredentials {
  clientId: string;
  clientSecret: string;
  robotCode?: string;
  savedAt: string;
}

export interface FeishuBotCredentials {
  appId: string;
  appSecret: string;
  domain?: "feishu" | "lark";
  savedAt: string;
}

// ── Per-Bot Messages & Stream Events ────────────────────────────────────────

export interface BotMessageToolCall {
  toolId: string;
  name: string;
  status: "done" | "error";
  summary?: string;
  durationMs?: number;
}

export interface BotMessageMark {
  index: number;
  selector: string;
  desc?: string;
  annotation?: string;
}

export interface BotMessageReference {
  url?: string;
  title?: string;
  selector?: string;
  note?: string;
}

export interface BotMessageContext {
  pageUrl?: string;
  marks?: BotMessageMark[];
  references?: BotMessageReference[];
  imageCount?: number;
}

export interface BotMessageRecord {
  id: string;
  ts: string;
  role: "user" | "bot";
  channel: string;
  sender: string;
  text: string;
  context?: BotMessageContext;
  reasoning?: string;
  meta?: string;
  tools?: BotMessageToolCall[];
  scopedDirs?: string[];
  collab?: BotCollabSummary;
}

export interface BotLiveToolState {
  toolId: string;
  name: string;
  status: "running" | "done" | "error";
  summary?: string;
  durationMs?: number;
}

export interface BotActiveTurnSnapshot {
  channel: string;
  text: string;
  reasoning?: string;
  tools: BotLiveToolState[];
  internal?: boolean;
  statusLabel?: string;
}

export type BotStreamEvent =
  | { type: "connected"; botId: string; activeTurn: BotActiveTurnSnapshot | null }
  | {
      type: "turn_start";
      botId: string;
      channel: string;
      userMessage?: BotMessageRecord;
      internal?: boolean;
      statusLabel?: string;
    }
  | { type: "delta"; botId: string; text: string }
  | { type: "reasoning_delta"; botId: string; text: string }
  | { type: "tool_start"; botId: string; toolId: string; name: string }
  | { type: "tool_update"; botId: string; toolId: string; name: string; summary: string }
  | {
      type: "tool_end";
      botId: string;
      toolId: string;
      name: string;
      ok: boolean;
      summary?: string;
      durationMs?: number;
    }
  | { type: "turn_end"; botId: string; botMessage: BotMessageRecord }
  | {
      type: "project_switched";
      botId: string;
      activeProjectId: string;
      selectedProjectIds: string[];
      projects: BotProjectRecord[];
    }
  | { type: "mailbox_updated"; botId: string; unreadMailCount: number }
  | { type: "error"; botId: string; code: string; message: string }
  | { type: "pong" };

export interface HubServerConfig {
  port: number;
  host: string;
  devtailorPort?: number;
  devtailorHost?: string;
}

export interface WsBotSocketData {
  botId: string;
  unsubscribeBot?: () => void;
}
