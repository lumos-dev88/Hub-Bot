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
import type { ServerBotView } from "@/features/bots/api";
import type { BotRoleTier } from "@/features/bots/catalog";

export type {
  HubWsNodeBotSubscriptionHandle,
  HubWsNodeBotSubscriptionOptions,
  NodeBotStreamEvent,
};

export type NodeFrameworkId = "antigravity" | "opencode" | "custom";

export interface GitEngineInfo {
  mode: "system" | "builtin";
  systemAvailable: boolean;
  version?: string;
}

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
  gitBranch?: string;
  gitDirtyCount?: number;
  updatedAt: string;
}

export interface NodeBotView {
  bot: NodeBotRecord;
  runtime: NodeBotRuntime;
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
  tokenPreview: string;
  bots: NodeBotView[];
  detectedFrameworks: DetectedFramework[];
  gitEngine?: GitEngineInfo;
  adoptedBindings?: EdgeNodeAdoptedBinding[];
  createdAt: string;
  connectedAt?: string;
  lastSeenAt?: string;
}

export interface AdoptRemoteBotInput {
  workspaceId?: string;
  name?: string;
  tier?: BotRoleTier;
  roleTitle?: string;
  reportsTo?: string;
  description?: string;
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

// ── HUB-26 Cross-Device Read-Only Code Review & Internal Git Types ─────────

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
  files: ChangedFileEntry[];
  totalFiles: number;
  skippedCount?: number;
  selectedPath?: string;
  diff?: string;
  binary?: boolean;
  truncated?: boolean;
}

export interface RemoteFileEntry {
  path: string;
  name: string;
  isDir: boolean;
  sizeBytes: number;
}

export interface RemoteListFilesResult {
  botId: string;
  root: string;
  entries: RemoteFileEntry[];
  truncated: boolean;
}

export interface RemoteReadFileResult {
  botId: string;
  path: string;
  content: string;
  totalLines: number;
  startLine: number;
  endLine: number;
  truncated: boolean;
  binary: boolean;
}

export interface RemoteGrepMatch {
  path: string;
  line: number;
  text: string;
}

export interface RemoteGrepFilesResult {
  botId: string;
  query: string;
  matches: RemoteGrepMatch[];
  truncated: boolean;
}

export interface RemoteGitSyncInput {
  repoUrl: string;
  branch?: string;
  remoteName?: string;
}

export interface RemoteGitSyncResult {
  botId: string;
  engine: "system" | "builtin";
  remoteName: string;
  branch: string;
  headCommit?: string;
  synced: true;
}

export interface RemoteGitPushInput {
  repoUrl: string;
  branch?: string;
  commitMessage?: string;
  remoteName?: string;
}

export interface RemoteGitPushResult {
  botId: string;
  engine: "system" | "builtin";
  remoteName: string;
  branch: string;
  commitHash: string;
  pushed: true;
  filesCommitted: number;
  skippedFiles?: string[];
}

export interface InternalGitRepoInfo {
  workspaceId: string;
  name: string;
  clonePath: string;
  defaultBranch: string;
  branches: string[];
  headCommit?: string;
  updatedAt: string;
}

export interface CreateInternalGitRepoInput {
  workspaceId?: string;
  name: string;
  seedFromDir?: string;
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

// ── HUB-26 Remote Bot Read-Only Code Review & Internal Git REST ─────────────

export async function apiInspectRemoteBotChanges(
  nodeKey: string,
  botId: string,
  opts?: { path?: string; refreshBaseline?: boolean },
): Promise<InspectChangesResult> {
  const qs = buildQuery({
    path: opts?.path,
    refreshBaseline: opts?.refreshBaseline ? "true" : undefined,
  });
  const res = await fetch(
    apiUrl(`/nodes/${encodeURIComponent(nodeKey)}/bots/${encodeURIComponent(botId)}/changes${qs}`),
    {
      credentials: credentialsMode(),
      headers: authHeaders(),
    },
  );
  return unwrapApiResponse<InspectChangesResult>(res);
}

export async function apiListRemoteBotFiles(
  nodeKey: string,
  botId: string,
  opts?: { path?: string; maxDepth?: number },
): Promise<RemoteListFilesResult> {
  const qs = buildQuery({
    path: opts?.path,
    maxDepth: opts?.maxDepth,
  });
  const res = await fetch(
    apiUrl(`/nodes/${encodeURIComponent(nodeKey)}/bots/${encodeURIComponent(botId)}/files${qs}`),
    {
      credentials: credentialsMode(),
      headers: authHeaders(),
    },
  );
  return unwrapApiResponse<RemoteListFilesResult>(res);
}

export async function apiReadRemoteBotFile(
  nodeKey: string,
  botId: string,
  opts: { path: string; startLine?: number; endLine?: number },
): Promise<RemoteReadFileResult> {
  const qs = buildQuery({
    path: opts.path,
    startLine: opts.startLine,
    endLine: opts.endLine,
  });
  const res = await fetch(
    apiUrl(`/nodes/${encodeURIComponent(nodeKey)}/bots/${encodeURIComponent(botId)}/file${qs}`),
    {
      credentials: credentialsMode(),
      headers: authHeaders(),
    },
  );
  return unwrapApiResponse<RemoteReadFileResult>(res);
}

export async function apiGrepRemoteBotFiles(
  nodeKey: string,
  botId: string,
  opts: { query: string; path?: string; maxResults?: number },
): Promise<RemoteGrepFilesResult> {
  const qs = buildQuery({
    query: opts.query,
    path: opts.path,
    maxResults: opts.maxResults,
  });
  const res = await fetch(
    apiUrl(`/nodes/${encodeURIComponent(nodeKey)}/bots/${encodeURIComponent(botId)}/grep${qs}`),
    {
      credentials: credentialsMode(),
      headers: authHeaders(),
    },
  );
  return unwrapApiResponse<RemoteGrepFilesResult>(res);
}

export async function apiSyncRemoteBotGit(
  nodeKey: string,
  botId: string,
  input: RemoteGitSyncInput,
): Promise<RemoteGitSyncResult> {
  const res = await fetch(
    apiUrl(`/nodes/${encodeURIComponent(nodeKey)}/bots/${encodeURIComponent(botId)}/git/sync`),
    {
      method: "POST",
      credentials: credentialsMode(),
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(input),
    },
  );
  return unwrapApiResponse<RemoteGitSyncResult>(res);
}

export async function apiPushRemoteBotGitBranch(
  nodeKey: string,
  botId: string,
  input: RemoteGitPushInput,
): Promise<RemoteGitPushResult> {
  const res = await fetch(
    apiUrl(`/nodes/${encodeURIComponent(nodeKey)}/bots/${encodeURIComponent(botId)}/git/push`),
    {
      method: "POST",
      credentials: credentialsMode(),
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(input),
    },
  );
  return unwrapApiResponse<RemoteGitPushResult>(res);
}

export async function apiFetchInternalGitRepos(
  workspaceId?: string,
): Promise<{ repos: InternalGitRepoInfo[] }> {
  const qs = buildQuery({ workspaceId });
  const res = await fetch(apiUrl(`/git/repos${qs}`), {
    credentials: credentialsMode(),
    headers: authHeaders(),
  });
  return unwrapApiResponse<{ repos: InternalGitRepoInfo[] }>(res);
}

export async function apiCreateInternalGitRepo(
  input: CreateInternalGitRepoInput,
): Promise<{ repo: InternalGitRepoInfo }> {
  const res = await fetch(apiUrl("/git/repos"), {
    method: "POST",
    credentials: credentialsMode(),
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(input),
  });
  return unwrapApiResponse<{ repo: InternalGitRepoInfo }>(res);
}

// ── HUB-27 Adopt Remote Edge Bot as Center Swarm Employee ──────────────────

export async function apiAdoptRemoteBot(
  nodeKey: string,
  remoteBotId: string,
  input: AdoptRemoteBotInput,
): Promise<{ bot: ServerBotView }> {
  const res = await fetch(
    apiUrl(`/nodes/${encodeURIComponent(nodeKey)}/bots/${encodeURIComponent(remoteBotId)}/adopt`),
    {
      method: "POST",
      credentials: credentialsMode(),
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(input),
    },
  );
  return unwrapApiResponse<{ bot: ServerBotView }>(res);
}

// ── Multiplexed Remote Bot Streaming over shared singleton `/ws` ────────────

export function connectRemoteNodeBotWs(
  nodeId: string,
  botId: string,
  options: HubWsNodeBotSubscriptionOptions,
): HubWsNodeBotSubscriptionHandle {
  return hubWs.subscribeNodeBot(nodeId, botId, options);
}
