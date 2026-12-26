/**
 * Hub-Bot Web — Edge Nodes Federation REST & Multiplexed WS Client (`contract/hub-node-federation-v1`)
 *
 * All REST calls go through unified `ApiEnvelope` unwrapping (`unwrapApiResponse`),
 * and remote Bot streaming reuses the single tab-global `/ws` via `hubWs.subscribeNodeBot`.
 */

import {
  HubApiClientError,
  apiUrl,
  authHeaders,
  credentialsMode,
  unwrapApiResponse,
} from "@/lib/auth-api";
import type {
  HubWsNodeBotSubscriptionHandle,
  HubWsNodeBotSubscriptionOptions,
  NodeBotStreamEvent,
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
  ffOnly?: boolean;
  checkoutBranch?: string;
}

export interface RemoteGitSyncResult {
  botId: string;
  engine: "system" | "builtin";
  remoteName: string;
  branch: string;
  headCommit?: string;
  fastForwarded?: boolean;
  dirtySkippedFf?: boolean;
  behindCount?: number;
  aheadCount?: number;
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

// ── HUB-31 Internal Git Branch Review (PR) & Serial Merge Types ────────────

export interface InternalGitBranchEntry {
  name: string;
  commit: string;
  updatedAt?: string;
  isBotBranch: boolean;
}

export interface ListInternalGitBranchesResult {
  workspaceId: string;
  name: string;
  defaultBranch: string;
  branches: InternalGitBranchEntry[];
}

export interface InternalGitCommitSummary {
  hash: string;
  shortHash: string;
  subject: string;
  author: string;
  date: string;
}

export interface InternalGitBranchDiffFile {
  path: string;
  status: string;
}

export interface InternalGitBranchDiffResult {
  workspaceId: string;
  name: string;
  base: string;
  head: string;
  baseCommit?: string;
  headCommit?: string;
  files: InternalGitBranchDiffFile[];
  diff: string;
  truncated: boolean;
  aheadCount?: number;
  behindCount?: number;
  commits?: InternalGitCommitSummary[];
  selectedPath?: string;
}

export type InternalGitMergeStrategy = "merge" | "squash" | "ff-only";

export type LocalWorkspaceSyncStatus =
  | "synced"
  | "skipped_dirty"
  | "skipped_branch_mismatch"
  | "not_configured";

export interface MergeInternalGitBranchInput {
  sourceBranch: string;
  targetBranch?: string;
  strategy?: InternalGitMergeStrategy;
  commitMessage?: string;
  deleteSourceBranch?: boolean;
  syncToLocalWorkspace?: boolean;
  expectedHeadSha?: string;
}

export interface WorktreeCleanupWarning {
  taskId: string;
  reason: string;
}

export interface MergeInternalGitBranchResult {
  workspaceId: string;
  name: string;
  sourceBranch: string;
  targetBranch: string;
  strategy: InternalGitMergeStrategy;
  baseCommit: string;
  sourceCommit: string;
  mergedCommit: string;
  deletedSourceBranch: boolean;
  localSyncStatus: LocalWorkspaceSyncStatus;
  localSyncMessage?: string;
  cleanedWorktreeTaskIds?: string[];
  worktreeCleanupWarnings?: WorktreeCleanupWarning[];
}

export interface HeadMismatchDetails {
  expectedHeadSha: string;
  actualHeadSha: string;
  sourceBranch: string;
}

export interface GitWorktreeView {
  taskId: string;
  title: string;
  taskStatus: string;
  assigneeBotId: string;
  assigneeBotName: string;
  repoName: string;
  branch: string;
  baseBranch: string;
  baseCommit: string;
  pushedCommit?: string;
  mergedCommit?: string;
  status: "active" | "merged" | "cleaned";
  worktreePath: string;
  exists: boolean;
  dirtyCount: number;
  aheadCount: number;
  createdAt: string;
  pushedAt?: string;
}

export interface ListGitWorktreesResult {
  workspaceId: string;
  worktrees: GitWorktreeView[];
}

export interface CleanupGitWorktreeResult {
  cleaned: true;
  taskId: string;
  branch: string;
  deletedLocalBranch: boolean;
}

export interface DeleteInternalGitBranchResult {
  deleted: true;
  workspaceId: string;
  name: string;
  branch: string;
}

/**
 * Extracts `conflictFiles` from a 409 `MERGE_CONFLICT` `HubApiClientError`.
 * Returns `null` when the error is not a merge conflict (including `HEAD_MISMATCH`).
 */
export function extractMergeConflictFiles(err: unknown): string[] | null {
  if (!(err instanceof HubApiClientError)) return null;
  if (err.code === "HEAD_MISMATCH") return null;
  if (err.code !== "MERGE_CONFLICT" && !(err.status === 409 && !err.code)) return null;
  const details = err.details as { conflictFiles?: unknown } | undefined;
  if (details && Array.isArray(details.conflictFiles)) {
    return details.conflictFiles.filter((f): f is string => typeof f === "string" && f.length > 0);
  }
  return [];
}

/**
 * Extracts `{ expectedHeadSha, actualHeadSha, sourceBranch }` from a 409
 * `HEAD_MISMATCH` `HubApiClientError` (HUB-39 anti-drift merge gate).
 */
export function extractHeadMismatchDetails(err: unknown): HeadMismatchDetails | null {
  if (!(err instanceof HubApiClientError)) return null;
  if (err.code !== "HEAD_MISMATCH") return null;
  const details = err.details as Record<string, unknown> | undefined;
  return {
    expectedHeadSha:
      typeof details?.expectedHeadSha === "string" ? details.expectedHeadSha : "",
    actualHeadSha:
      typeof details?.actualHeadSha === "string" ? details.actualHeadSha : "",
    sourceBranch:
      typeof details?.sourceBranch === "string" ? details.sourceBranch : "",
  };
}

/**
 * Counts truly live active worktrees, excluding ghost entries whose directory
 * has already been removed (`exists === false`) (HUB-48 BUG-15).
 */
export function countActiveLiveWorktrees(
  worktrees: readonly Pick<GitWorktreeView, "status" | "exists">[],
): number {
  return worktrees.filter((w) => w.status === "active" && w.exists !== false).length;
}

/**
 * Formats an isolated task worktree status into a concise Chinese label and
 * Apple light-first visual tone (zero green dots).
 */
export function formatWorktreeStatusMeta(
  status: GitWorktreeView["status"],
  opts?: { exists?: boolean; taskStatus?: string },
): {
  label: string;
  className: string;
  dotClassName: string;
} {
  switch (status) {
    case "active":
      if (opts?.exists === false) {
        return {
          label: opts.taskStatus === "completed" ? "已完成 · 目录已移除" : "目录已移除",
          className: "bg-[#FFF8EB] text-[#B64400]",
          dotClassName: "bg-[#D97706]",
        };
      }
      return {
        label: "隔离开发中",
        className: "bg-[#EEF5FE] text-[#0066CC]",
        dotClassName: "bg-[#0071E3]",
      };
    case "merged":
      return {
        label: "已合入",
        className: "bg-[#E8E8ED] text-[#424245]",
        dotClassName: "bg-[#6E6E73]",
      };
    case "cleaned":
      return {
        label: "已清理",
        className: "bg-[#F5F5F7] text-[#86868B]",
        dotClassName: "bg-[#AEAEB2]",
      };
  }
}

/**
 * Normalizes git `--name-status` single-letter codes (`A`/`M`/`D`/`R100`) or
 * word statuses into `ChangedFileStatus` for unified file-list badges.
 */
export function normalizeBranchFileStatus(raw: string): ChangedFileStatus {
  const upper = raw.trim().toUpperCase();
  if (upper === "A" || upper === "ADDED") return "added";
  if (upper === "D" || upper === "DELETED") return "deleted";
  if (upper.startsWith("R") || upper === "RENAMED") return "renamed";
  if (upper === "?" || upper === "??" || upper === "UNTRACKED") return "untracked";
  return "modified";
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

// ── HUB-35: System Doctor & Edge Upgrade Guidance ───────────────────────────

export type DoctorCheckStatus = "ok" | "warn" | "error";

export interface DoctorCheckItem {
  id: string;
  label: string;
  status: DoctorCheckStatus;
  summary: string;
  detail?: string;
  fixable?: boolean;
  suggestion?: string;
}

export interface DoctorReportSummary {
  status: DoctorCheckStatus;
  ok: number;
  warn: number;
  error: number;
  fixable: number;
}

export interface DoctorReport {
  generatedAt: string;
  summary: DoctorReportSummary;
  checks: DoctorCheckItem[];
}

export interface HubDoctorReport extends DoctorReport {
  hubDir: string;
  version: string;
  expectedEdgeVersion: string | null;
}

export interface HubDoctorFixAction {
  id: string;
  action: string;
}

export interface HubDoctorFixResult {
  fixed: HubDoctorFixAction[];
  report: DoctorReport;
}

export interface EdgeNodesListResponse {
  nodes: EdgeNodeView[];
  expectedEdgeVersion: string | null;
}

export interface EdgeNodeUpgradeGuide {
  binaryName: string;
  versionDelta: string;
  command: string;
  stepsSummary: string;
}

export function buildEdgeNodeUpgradeGuide(
  node: Pick<EdgeNodeView, "name" | "os" | "arch" | "version">,
  expectedVersion: string | null,
): EdgeNodeUpgradeGuide {
  const os = (node.os || "linux").toLowerCase();
  const arch = (node.arch || "amd64").toLowerCase();
  const currentLabel = node.version?.trim() || "未知";
  const targetLabel = expectedVersion?.trim() || "最新版";
  const versionDelta = `${currentLabel} → ${targetLabel}`;

  if (os === "windows") {
    const binaryName = `hub-node-windows-${arch}.exe`;
    return {
      binaryName,
      versionDelta,
      stepsSummary: `下载 ${binaryName}，核对 SHA-256 后替换原程序并重启边缘服务（可用 hub-node install 配置开机自启）。`,
      command: [
        `# 1. 核对下载文件 SHA-256`,
        `Get-FileHash .\\${binaryName} -Algorithm SHA256`,
        `# 2. 停止旧进程、替换二进制后启动（或运行 hub-node doctor 复核）`,
        `.\\${binaryName} doctor`,
      ].join("\n"),
    };
  }

  const binaryName = `hub-node-${os}-${arch}`;
  const hashCmd = os === "darwin" ? "shasum -a 256" : "sha256sum";
  return {
    binaryName,
    versionDelta,
    stepsSummary: `下载 ${binaryName}，校验 SHA-256 并赋予可执行权限后替换重启（可用 hub-node install 配置守护自启）。`,
    command: [
      `# 1. 校验 SHA-256 并赋予可执行权限`,
      `${hashCmd} ./${binaryName} && chmod +x ./${binaryName}`,
      `# 2. 替换旧二进制并执行 4 项连通体检`,
      `./${binaryName} doctor`,
    ].join("\n"),
  };
}

export function shouldShowDirtyBehindBranchHint(
  changes: Pick<InspectChangesResult, "mode" | "behindCount" | "files"> | null,
): boolean {
  if (!changes) return false;
  return (
    changes.mode === "git" &&
    (changes.behindCount ?? 0) > 0 &&
    (changes.files?.length ?? 0) > 0
  );
}

// ── Edge Node Pairing & Discovery ───────────────────────────────────────────

export async function apiFetchEdgeNodes(): Promise<EdgeNodesListResponse> {
  const res = await fetch(apiUrl("/nodes"), {
    credentials: credentialsMode(),
    headers: authHeaders(),
  });
  const data = await unwrapApiResponse<{
    nodes: EdgeNodeView[];
    expectedEdgeVersion?: string | null;
  }>(res);
  return {
    nodes: data.nodes ?? [],
    expectedEdgeVersion: data.expectedEdgeVersion ?? null,
  };
}

export const fetchEdgeNodes = apiFetchEdgeNodes;

export async function fetchHubDoctor(): Promise<HubDoctorReport> {
  const res = await fetch(apiUrl("/doctor"), {
    credentials: credentialsMode(),
    headers: authHeaders(),
  });
  return unwrapApiResponse<HubDoctorReport>(res);
}

export async function runHubDoctorFix(): Promise<HubDoctorFixResult> {
  const res = await fetch(apiUrl("/doctor/fix"), {
    method: "POST",
    credentials: credentialsMode(),
    headers: authHeaders(),
  });
  return unwrapApiResponse<HubDoctorFixResult>(res);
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

// ── HUB-31 Internal Git Branch Review (PR), Merge & Delete REST ────────────

export async function apiListInternalGitBranches(
  workspaceId: string,
  repo: string,
): Promise<ListInternalGitBranchesResult> {
  const res = await fetch(
    apiUrl(
      `/git/repos/${encodeURIComponent(workspaceId)}/${encodeURIComponent(repo)}/branches`,
    ),
    {
      credentials: credentialsMode(),
      headers: authHeaders(),
    },
  );
  return unwrapApiResponse<ListInternalGitBranchesResult>(res);
}

export async function apiFetchInternalGitDiff(
  workspaceId: string,
  repo: string,
  base: string,
  head: string,
  path?: string,
): Promise<InternalGitBranchDiffResult> {
  const qs = buildQuery({ base, head, path });
  const res = await fetch(
    apiUrl(
      `/git/repos/${encodeURIComponent(workspaceId)}/${encodeURIComponent(repo)}/diff${qs}`,
    ),
    {
      credentials: credentialsMode(),
      headers: authHeaders(),
    },
  );
  return unwrapApiResponse<InternalGitBranchDiffResult>(res);
}

export async function apiMergeInternalGitBranch(
  workspaceId: string,
  repo: string,
  input: MergeInternalGitBranchInput,
): Promise<MergeInternalGitBranchResult> {
  const res = await fetch(
    apiUrl(
      `/git/repos/${encodeURIComponent(workspaceId)}/${encodeURIComponent(repo)}/merge`,
    ),
    {
      method: "POST",
      credentials: credentialsMode(),
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(input),
    },
  );
  return unwrapApiResponse<MergeInternalGitBranchResult>(res);
}

export async function apiDeleteInternalGitBranch(
  workspaceId: string,
  repo: string,
  branch: string,
): Promise<DeleteInternalGitBranchResult> {
  const qs = buildQuery({ name: branch });
  const res = await fetch(
    apiUrl(
      `/git/repos/${encodeURIComponent(workspaceId)}/${encodeURIComponent(repo)}/branch${qs}`,
    ),
    {
      method: "DELETE",
      credentials: credentialsMode(),
      headers: authHeaders(),
    },
  );
  return unwrapApiResponse<DeleteInternalGitBranchResult>(res);
}

// ── HUB-39 Isolated Local Git Worktrees REST ───────────────────────────────

export async function apiListGitWorktrees(
  workspaceId: string,
): Promise<ListGitWorktreesResult> {
  const qs = buildQuery({ workspaceId });
  const res = await fetch(apiUrl(`/git/worktrees${qs}`), {
    credentials: credentialsMode(),
    headers: authHeaders(),
  });
  return unwrapApiResponse<ListGitWorktreesResult>(res);
}

export async function apiCleanupGitWorktree(
  taskId: string,
  force = false,
): Promise<CleanupGitWorktreeResult> {
  const qs = buildQuery({ force: force ? "true" : "false" });
  const res = await fetch(
    apiUrl(`/git/worktrees/${encodeURIComponent(taskId)}${qs}`),
    {
      method: "DELETE",
      credentials: credentialsMode(),
      headers: authHeaders(),
    },
  );
  return unwrapApiResponse<CleanupGitWorktreeResult>(res);
}

export const apiGetInternalGitBranchDiff = apiFetchInternalGitDiff;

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
