/**
 * Hub-Node Web — Domain, REST API & Multiplexed WebSocket Types (`contract/hub-node-v1`)
 */

export interface ApiErrorDetail {
  code: string;
  message: string;
  details?: unknown;
}

export interface ApiSuccessEnvelope<T> {
  ok: true;
  data: T;
  requestId: string;
}

export interface ApiErrorEnvelope {
  ok: false;
  error: ApiErrorDetail;
  requestId: string;
}

export type ApiEnvelope<T> = ApiSuccessEnvelope<T> | ApiErrorEnvelope;

export type FrameworkId = "antigravity" | "opencode" | "custom";

export type HubUplinkStatus =
  | "disabled"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "error";

export interface NodeHealth {
  status: string;
  version: string;
  nodeId: string;
  hostname: string;
  os: string;
  arch: string;
  uptimeSec: number;
}

export interface DetectedFramework {
  id: FrameworkId;
  label: string;
  command: string;
  args: string[];
  available: boolean;
  resolvedPath?: string;
}

export interface HubUplinkInfo {
  enabled: boolean;
  hubUrl: string;
  hasNodeToken: boolean;
  nodeTokenPreview?: string;
  status: HubUplinkStatus;
  lastError?: string;
  lastConnectedAt?: string;
}

export type GitEngineMode = "system" | "builtin";

export interface GitEngineInfo {
  mode: GitEngineMode;
  systemAvailable: boolean;
  version?: string;
}

export interface NodeInfo {
  nodeId: string;
  name: string;
  hostname: string;
  os: string;
  arch: string;
  version: string;
  listenAddr: string;
  dataDir: string;
  uptimeSec: number;
  botStats: {
    total: number;
    running: number;
  };
  hubUplink: HubUplinkInfo;
  detectedFrameworks: DetectedFramework[];
  gitEngine?: GitEngineInfo;
}

export interface UpdateNodeConfigPayload {
  name?: string;
  hubUplink?: {
    enabled?: boolean;
    hubUrl?: string;
    nodeToken?: string | null;
  };
}

export interface ReconnectUplinkResult {
  accepted: boolean;
  status: HubUplinkStatus;
}

export interface NodeMcpHeader {
  name: string;
  value: string;
}

export interface NodeMcpServerSpec {
  name: string;
  url: string;
  headers?: NodeMcpHeader[];
}

export interface NodeBotRecord {
  id: string;
  name: string;
  description: string;
  framework: FrameworkId;
  command?: string;
  args?: string[];
  workingDir: string;
  model?: string;
  skipPermissions?: boolean;
  enabled: boolean;
  mcpServers?: NodeMcpServerSpec[];
  createdAt: string;
  updatedAt: string;
}

export type NodeBotStatus = "stopped" | "starting" | "running" | "error";

export interface NodeBotAvailableModel {
  modelId: string;
  name: string;
}

export interface NodeBotRuntime {
  status: NodeBotStatus;
  activeTurns: number;
  pid?: number;
  sessionId?: string;
  currentModelId?: string;
  availableModels?: NodeBotAvailableModel[];
  lastError?: string;
  gitBranch?: string;
  gitDirtyCount?: number;
  updatedAt: string;
}

export interface NodeBotView {
  bot: NodeBotRecord;
  runtime: NodeBotRuntime;
}

export interface CreateNodeBotPayload {
  name: string;
  description?: string;
  framework: FrameworkId;
  command?: string;
  args?: string[];
  workingDir: string;
  model?: string;
  skipPermissions?: boolean;
  enabled?: boolean;
  mcpServers?: NodeMcpServerSpec[];
}

export type UpdateNodeBotPayload = Partial<CreateNodeBotPayload>;

export interface NodeChatToolCall {
  id: string;
  name: string;
  status: "running" | "done" | "error";
}

export interface NodeChatMessage {
  id: string;
  botId: string;
  role: "user" | "bot" | "system";
  text: string;
  reasoning?: string;
  tools?: NodeChatToolCall[];
  status?: "done" | "interrupted" | "error";
  ts: string;
}

export type NodeLogLevel = "debug" | "info" | "warn" | "error";

export interface NodeLogEntry {
  id: string;
  ts: string;
  level: NodeLogLevel;
  module: string;
  botId?: string;
  message: string;
}

export interface NodeWsGlobalEvent {
  type: "node_updated" | "bot_updated" | "log_entry";
  ts: string;
  botId?: string;
  bot?: NodeBotView;
  log?: NodeLogEntry;
}

export type NodeBotStreamEventType =
  | "connected"
  | "turn_start"
  | "delta"
  | "reasoning_delta"
  | "tool_start"
  | "tool_end"
  | "turn_end"
  | "error";

export interface NodeBotStreamEvent {
  type: NodeBotStreamEventType;
  turnId?: string;
  text?: string;
  toolId?: string;
  toolName?: string;
  ok?: boolean;
  message?: string;
  status?: NodeBotStatus | "done" | "interrupted";
  activeTurns?: number;
  ts?: string;
}

export type NodeWsConnectionState =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "closed";

export type ChangedFileStatus =
  | "added"
  | "modified"
  | "deleted"
  | "untracked"
  | "renamed";

export interface ChangedFileEntry {
  path: string;
  status: ChangedFileStatus;
  sizeBytes?: number;
  binary?: boolean;
}

export interface InspectChangesResult {
  botId: string;
  workingDir: string;
  mode: "git" | "snapshot";
  gitEngine: GitEngineInfo;
  branch?: string;
  baseTime?: string;
  behindCount?: number;
  aheadCount?: number;
  trackingRemote?: string;
  files: ChangedFileEntry[];
  totalFiles: number;
  skippedCount?: number;
  selectedPath?: string;
  diff?: string;
  binary?: boolean;
  truncated?: boolean;
}

export type NodeDoctorCheckStatus = "ok" | "warn" | "error";

export interface NodeDoctorCheckItem {
  id: string;
  label: string;
  status: NodeDoctorCheckStatus;
  summary: string;
  detail?: string;
  fixable?: boolean;
  suggestion?: string;
}

export interface NodeDoctorSummary {
  status: NodeDoctorCheckStatus;
  ok: number;
  warn: number;
  error: number;
  fixable: number;
}

export interface NodeDoctorReport {
  generatedAt: string;
  nodeId: string;
  name: string;
  version: string;
  os: string;
  arch: string;
  summary: NodeDoctorSummary;
  checks: NodeDoctorCheckItem[];
}

export type MainViewId = "bots" | "logs" | "settings";
