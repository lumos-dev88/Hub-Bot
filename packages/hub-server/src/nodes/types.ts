/**
 * Hub-Bot — Edge Node Federation Domain Types (`contract/hub-node-federation-v1`)
 *
 * Strictly self-contained module with ZERO imports of `bots/manager.ts`.
 */

import type { BotRoleTier } from "../bots/types.js";

export interface GitEngineInfo {
  mode: "system" | "builtin";
  systemAvailable: boolean;
  version?: string;
}

export interface DetectedFramework {
  id: "antigravity" | "opencode" | "custom" | string;
  label: string;
  command: string;
  args: string[];
  available: boolean;
  resolvedPath?: string;
  [key: string]: unknown;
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
  framework: "antigravity" | "opencode" | "custom" | string;
  command?: string;
  args?: string[];
  workingDir: string;
  model?: string;
  skipPermissions?: boolean;
  enabled: boolean;
  mcpServers?: NodeMcpServerSpec[];
  createdAt: string;
  updatedAt: string;
  [key: string]: unknown;
}

export interface NodeBotRuntime {
  status: "stopped" | "starting" | "running" | "error" | string;
  activeTurns: number;
  pid?: number;
  sessionId?: string;
  currentModelId?: string;
  availableModels?: Array<{ modelId: string; name: string }>;
  lastError?: string;
  updatedAt: string;
  [key: string]: unknown;
}

/**
 * Matches `contract/hub-node-v1` & Go `internal/domain.NodeBotView` (`{ bot, runtime }`).
 */
export interface NodeBotView {
  bot: NodeBotRecord;
  runtime: NodeBotRuntime;
}

export interface NodeBotStreamEvent {
  type: string;
  ts?: string;
  botId?: string;
  status?: string;
  activeTurns?: number;
  text?: string;
  turnId?: string;
  toolId?: string;
  toolName?: string;
  ok?: boolean;
  message?: string;
  code?: string;
  [key: string]: unknown;
}

export type EdgeNodeRpcMethod =
  | "get_info"
  | "list_bots"
  | "create_bot"
  | "update_bot"
  | "delete_bot"
  | "start_bot"
  | "stop_bot"
  | "restart_bot"
  | "interrupt_bot"
  | "get_messages"
  | "send_prompt"
  | "get_logs"
  | "inspect_changes"
  | "list_files"
  | "read_file"
  | "grep_files"
  | "git_sync"
  | "git_push_branch";

export type EdgeNodeEventReason =
  | "paired"
  | "revoked"
  | "connected"
  | "disconnected"
  | "bots_updated"
  | "info_updated";

/**
 * Persisted pairing record in `<HUB_DIR>/state/nodes.json` (`0600`).
 * NEVER stores plaintext `nodeToken` — only SHA-256 `tokenHash` + `tokenPreview`.
 */
export interface EdgeNodePairingRecord {
  pairingId: string;
  nodeId?: string;
  label: string;
  name?: string;
  hostname?: string;
  os?: string;
  arch?: string;
  version?: string;
  tokenHash: string;
  tokenPreview: string;
  botsSnapshot?: NodeBotView[];
  detectedFrameworks?: DetectedFramework[];
  gitEngine?: GitEngineInfo;
  createdAt: string;
  lastSeenAt?: string;
}

export interface EdgeNodeAdoptedBinding {
  remoteBotId: string;
  centerBotId: string;
  workspaceId: string;
  name: string;
  tier: BotRoleTier;
  roleTitle?: string;
}

export interface EdgeNodeView {
  id: string;
  pairingId: string;
  nodeId?: string;
  label: string;
  name: string;
  online: boolean;
  hostname?: string;
  os?: string;
  arch?: string;
  version?: string;
  versionOutdated?: boolean;
  tokenPreview: string;
  bots: NodeBotView[];
  detectedFrameworks: DetectedFramework[];
  gitEngine?: GitEngineInfo;
  adoptedBindings?: EdgeNodeAdoptedBinding[];
  createdAt: string;
  connectedAt?: string;
  lastSeenAt?: string;
}

export interface EdgeNodeMcpTunnelRequest {
  pairingId: string;
  reqId: string;
  botId: string;
  method: "POST" | "DELETE";
  body?: unknown;
}

export interface EdgeNodeMcpTunnelResponse {
  status: number;
  body?: unknown;
}

export interface EdgeNodeSocketLike {
  data: {
    kind?: "browser" | "edge_node";
    pairingId?: string;
    botId?: string;
  };
  send(data: string): unknown;
  close(code?: number, reason?: string): void;
}
