/**
 * Hub-Bot Web — Edge Nodes Federation REST & Multiplexed WS Client (`contract/hub-node-federation-v1`)
 *
 * All REST calls go through unified `ApiEnvelope` unwrapping (`unwrapApiResponse`),
 * and remote Bot streaming reuses the single tab-global `/ws` via `hubWs.subscribeNodeBot`.
 */

import {
  apiUrl,
  authHeaders,
  credentialsMode,
  unwrapApiResponse,
} from "@/lib/auth-api";
import {
  hubWs,
  type HubWsNodeBotSubscriptionHandle,
  type HubWsNodeBotSubscriptionOptions,
  type NodeBotStreamEvent,
} from "@/lib/hub-ws";

export type {
  HubWsNodeBotSubscriptionHandle,
  HubWsNodeBotSubscriptionOptions,
  NodeBotStreamEvent,
};

export type NodeFrameworkId = "antigravity" | "opencode" | "custom";

export interface DetectedFramework {
  id: NodeFrameworkId;
  label: string;
  command: string;
  args: string[];
  available: boolean;
  resolvedPath?: string;
}

export interface NodeMcpServerSpec {
  name: string;
  url: string;
  headers?: Array<{ name: string; value: string }>;
}

export interface NodeBotRecord {
  id: string;
  name: string;
  description: string;
  framework: NodeFrameworkId;
  command?: string;
  args?: string[];
  workingDir: string;
  model?: string;
  enabled: boolean;
  mcpServers?: NodeMcpServerSpec[];
  createdAt: string;
  updatedAt: string;
}

export interface NodeBotRuntime {
  status: "stopped" | "starting" | "running" | "error";
  activeTurns: number;
  pid?: number;
  sessionId?: string;
  currentModelId?: string;
  availableModels?: Array<{ modelId: string; name: string }>;
  lastError?: string;
  updatedAt: string;
}

export interface NodeBotView {
  bot: NodeBotRecord;
  runtime: NodeBotRuntime;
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
  tokenPreview: string;
  bots: NodeBotView[];
  detectedFrameworks: DetectedFramework[];
  createdAt: string;
  connectedAt?: string;
  lastSeenAt?: string;
}

export interface PairEdgeNodeResult {
  node: EdgeNodeView;
  nodeToken: string;
  wsPath: string;
}

export interface NodeChatToolItem {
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
  tools?: NodeChatToolItem[];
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

export interface CreateRemoteBotInput {
  name: string;
  description?: string;
  framework: NodeFrameworkId;
  command?: string;
  args?: string[];
  workingDir: string;
  model?: string;
  enabled?: boolean;
  mcpServers?: NodeMcpServerSpec[];
}

export interface UpdateRemoteBotInput {
  name?: string;
  description?: string;
  framework?: NodeFrameworkId;
  command?: string;
  args?: string[];
  workingDir?: string;
  model?: string;
  enabled?: boolean;
  mcpServers?: NodeMcpServerSpec[];
}

export interface FetchRemoteLogsParams {
  limit?: number;
  botId?: string;
  level?: NodeLogLevel;
}

export const DEFAULT_NODE_FRAMEWORKS: DetectedFramework[] = [
  {
    id: "antigravity",
    label: "Antigravity (ACP)",
    command: "agy",
    args: ["acp"],
    available: false,
  },
  {
    id: "opencode",
    label: "OpenCode (ACP)",
    command: "opencode",
    args: ["acp"],
    available: false,
  },
  {
    id: "custom",
    label: "自定义 ACP 命令",
    command: "",
    args: [],
    available: true,
  },
];

export function buildHubNodeWsUrl(wsPath = "/ws/node"): string {
  const normalizedPath = wsPath.startsWith("/") ? wsPath : `/${wsPath}`;
  const isHttps = typeof window !== "undefined" && window.location.protocol === "https:";
  const isFile = typeof window !== "undefined" && window.location.protocol === "file:";
  const protocol = isHttps ? "wss:" : "ws:";
  const host =
    typeof window === "undefined" || isFile || !window.location.host
      ? "127.0.0.1:9900"
      : window.location.host;
  return `${protocol}//${host}${normalizedPath}`;
}

function buildQuery(params: Record<string, string | number | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === "") continue;
    sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
}

// ── Edge Node Pairing & Discovery ───────────────────────────────────────────

export async function apiFetchEdgeNodes(): Promise<{ nodes: EdgeNodeView[] }> {
  const res = await fetch(apiUrl("/nodes"), {
    credentials: credentialsMode(),
    headers: authHeaders(),
  });
  return unwrapApiResponse<{ nodes: EdgeNodeView[] }>(res);
}

export async function apiPairEdgeNode(
  input?: { label?: string },
): Promise<PairEdgeNodeResult> {
  const res = await fetch(apiUrl("/nodes/pair"), {
    method: "POST",
    credentials: credentialsMode(),
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(input?.label?.trim() ? { label: input.label.trim() } : {}),
  });
  return unwrapApiResponse<PairEdgeNodeResult>(res);
}

export async function apiRevokeEdgeNode(
  nodeKey: string,
): Promise<{ deleted: true; id: string }> {
  const res = await fetch(apiUrl(`/nodes/${encodeURIComponent(nodeKey)}`), {
    method: "DELETE",
    credentials: credentialsMode(),
    headers: authHeaders(),
  });
  return unwrapApiResponse<{ deleted: true; id: string }>(res);
}

// ── Remote Node Bot Management ──────────────────────────────────────────────

export async function apiCreateRemoteBot(
  nodeKey: string,
  input: CreateRemoteBotInput,
): Promise<NodeBotView> {
  const res = await fetch(apiUrl(`/nodes/${encodeURIComponent(nodeKey)}/bots`), {
    method: "POST",
    credentials: credentialsMode(),
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(input),
  });
  return unwrapApiResponse<NodeBotView>(res);
}

export async function apiUpdateRemoteBot(
  nodeKey: string,
  botId: string,
  patch: UpdateRemoteBotInput,
): Promise<NodeBotView> {
  const res = await fetch(
    apiUrl(`/nodes/${encodeURIComponent(nodeKey)}/bots/${encodeURIComponent(botId)}`),
    {
      method: "PATCH",
      credentials: credentialsMode(),
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(patch),
    },
  );
  return unwrapApiResponse<NodeBotView>(res);
}

export async function apiDeleteRemoteBot(
  nodeKey: string,
  botId: string,
): Promise<{ deleted: true; id: string }> {
  const res = await fetch(
    apiUrl(`/nodes/${encodeURIComponent(nodeKey)}/bots/${encodeURIComponent(botId)}`),
    {
      method: "DELETE",
      credentials: credentialsMode(),
      headers: authHeaders(),
    },
  );
  return unwrapApiResponse<{ deleted: true; id: string }>(res);
}

export async function apiStartRemoteBot(
  nodeKey: string,
  botId: string,
): Promise<NodeBotView> {
  const res = await fetch(
    apiUrl(`/nodes/${encodeURIComponent(nodeKey)}/bots/${encodeURIComponent(botId)}/start`),
    {
      method: "POST",
      credentials: credentialsMode(),
      headers: authHeaders(),
    },
  );
  return unwrapApiResponse<NodeBotView>(res);
}

export async function apiStopRemoteBot(
  nodeKey: string,
  botId: string,
): Promise<NodeBotView> {
  const res = await fetch(
    apiUrl(`/nodes/${encodeURIComponent(nodeKey)}/bots/${encodeURIComponent(botId)}/stop`),
    {
      method: "POST",
      credentials: credentialsMode(),
      headers: authHeaders(),
    },
  );
  return unwrapApiResponse<NodeBotView>(res);
}

export async function apiRestartRemoteBot(
  nodeKey: string,
  botId: string,
): Promise<NodeBotView> {
  const res = await fetch(
    apiUrl(`/nodes/${encodeURIComponent(nodeKey)}/bots/${encodeURIComponent(botId)}/restart`),
    {
      method: "POST",
      credentials: credentialsMode(),
      headers: authHeaders(),
    },
  );
  return unwrapApiResponse<NodeBotView>(res);
}

export async function apiInterruptRemoteBot(
  nodeKey: string,
  botId: string,
): Promise<{ interrupted: boolean }> {
  const res = await fetch(
    apiUrl(`/nodes/${encodeURIComponent(nodeKey)}/bots/${encodeURIComponent(botId)}/interrupt`),
    {
      method: "POST",
      credentials: credentialsMode(),
      headers: authHeaders(),
    },
  );
  return unwrapApiResponse<{ interrupted: boolean }>(res);
}

export async function apiFetchRemoteBotMessages(
  nodeKey: string,
  botId: string,
  limit = 100,
): Promise<{ botId: string; messages: NodeChatMessage[] }> {
  const qs = buildQuery({ limit });
  const res = await fetch(
    apiUrl(`/nodes/${encodeURIComponent(nodeKey)}/bots/${encodeURIComponent(botId)}/messages${qs}`),
    {
      credentials: credentialsMode(),
      headers: authHeaders(),
    },
  );
  return unwrapApiResponse<{ botId: string; messages: NodeChatMessage[] }>(res);
}

export async function apiSendRemoteBotPrompt(
  nodeKey: string,
  botId: string,
  text: string,
): Promise<{ turnId: string; botId: string; accepted: true }> {
  const res = await fetch(
    apiUrl(`/nodes/${encodeURIComponent(nodeKey)}/bots/${encodeURIComponent(botId)}/prompt`),
    {
      method: "POST",
      credentials: credentialsMode(),
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ text }),
    },
  );
  return unwrapApiResponse<{ turnId: string; botId: string; accepted: true }>(res);
}

export async function apiFetchRemoteNodeLogs(
  nodeKey: string,
  params?: FetchRemoteLogsParams,
): Promise<{ entries: NodeLogEntry[] }> {
  const qs = buildQuery({
    limit: params?.limit ?? 200,
    botId: params?.botId,
    level: params?.level,
  });
  const res = await fetch(
    apiUrl(`/nodes/${encodeURIComponent(nodeKey)}/logs${qs}`),
    {
      credentials: credentialsMode(),
      headers: authHeaders(),
    },
  );
  return unwrapApiResponse<{ entries: NodeLogEntry[] }>(res);
}

// ── Multiplexed Remote Bot Streaming over shared singleton `/ws` ────────────

export function connectRemoteNodeBotWs(
  nodeId: string,
  botId: string,
  options: HubWsNodeBotSubscriptionOptions,
): HubWsNodeBotSubscriptionHandle {
  return hubWs.subscribeNodeBot(nodeId, botId, options);
}
