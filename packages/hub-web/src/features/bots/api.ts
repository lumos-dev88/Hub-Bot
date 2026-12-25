/**
 * Hub-Bot Web — Per-Bot Management, Channels & Realtime Stream API Client
 */

import {
  HubApiClientError,
  apiUrl,
  authHeaders,
  computeBackoffWithJitter,
  credentialsMode,
  emitAuthState,
  getDashboardBearerToken,
  isAuthRequired,
  unwrapApiResponse,
} from "@/lib/auth-api";
import {
  toBotMessageImageRefs,
  type AgentFrameworkId,
  type BotBlackboardEntry,
  type BotChannelType,
  type BotCollabSummary,
  type BotContextUsage,
  type BotFrameworkConfig,
  type BotHandoffMode,
  type BotHandoffRecord,
  type BotHandoffSummary,
  type BotMailboxMessage,
  type BotMessageBlock,
  type BotMessageContext,
  type BotMessageEventKind,
  type BotMessageImage,
  type BotMessageImageInputRef,
  type BotMessageSourceMeta,
  type BotMessageToolCall,
  type BotModelOption,
  type BotProject,
  type BotQueuedMessage,
  type BotQueuePauseReason,
  type BotRoleTier,
  type BotTurnMeta,
  type BotWakeSource,
  type DirectChatPolicy,
  type MailboxMessageKind,
  type SwarmTaskRecord,
  type SwarmTaskStatus,
  type WorkspaceDraft,
  type WorkspaceRecord,
  type WorkspaceSummary,
} from "./catalog";

export { HubApiClientError, unwrapApiResponse } from "@/lib/auth-api";
export type { BotChannelType } from "./catalog";

export interface DevTailorDeviceSummary {
  tokenId: string;
  label: string;
  pairedAt: string;
  lastUsedAt?: string;
}

export interface ServerBotChannel {
  type: BotChannelType;
  configured: boolean;
  connected: boolean;
  status: "online" | "offline" | "unconfigured" | "error";
  summary: string;
  lastError?: string;
  allowlist?: string[];
  pairedDevices?: DevTailorDeviceSummary[];
}

export interface ServerBotRecord {
  id: string;
  workspaceId?: string;
  name: string;
  description: string;
  tier?: BotRoleTier;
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

export type ServerBotModelOption = BotModelOption;
export type ServerBotProject = BotProject;

export interface ServerBotView {
  bot: ServerBotRecord;
  runtime: {
    status: "running" | "stopped" | "starting" | "error";
    sessionId?: string;
    lastError?: string;
    activeTurns: number;
    currentModelId?: string;
    availableModels?: ServerBotModelOption[];
    lockedWriteDirs?: string[];
    unreadMailCount?: number;
    queuedCount?: number;
    contextUsage?: BotContextUsage;
    supportsCompact?: boolean;
  };
  projects?: ServerBotProject[];
  selectedProjectIds?: string[];
  selectedDirs?: string[];
  activeProjectId?: string;
  channels: ServerBotChannel[];
}

export interface BrowseDirEntry {
  name: string;
  path: string;
  isGitRepo: boolean;
}

export interface BrowseDirsResponse {
  currentPath: string;
  parentPath: string | null;
  dirs: BrowseDirEntry[];
}

export interface BotProjectsResponse {
  activeProjectId: string;
  selectedProjectIds?: string[];
  selectedDirs?: string[];
  projects: ServerBotProject[];
}

export interface BlackboardResponse {
  entries: BotBlackboardEntry[];
  writeLeases: Array<{ dir: string; holderBotId: string; acquiredAt: number }>;
}

export interface PeerCollabResponse {
  collaboration: {
    fromBotId: string;
    toBotId: string;
    toBotName: string;
    mode: "consult" | "delegate_edit";
    scopedDirs: string[];
    reply: string;
    durationMs: number;
  };
}

export interface DeleteBotResponse {
  deleted: true;
  botId: string;
}

export interface InterruptBotResponse {
  interrupted: boolean;
}

export interface BotApiDraft {
  workspaceId?: string;
  name: string;
  description?: string;
  tier?: BotRoleTier;
  roleTitle?: string;
  reportsTo?: string;
  framework: AgentFrameworkId;
  frameworkConfig: BotFrameworkConfig;
  avatarSeed: number;
  avatarShape: string;
}

export interface WechatQrStartResponse {
  qrSessionId: string;
  qrUrl: string;
  expiresAt: number;
}

export interface WechatQrPollResponse {
  status: "pending" | "scanned" | "confirmed" | "expired" | "error";
  accountId?: string;
  userId?: string;
  error?: string;
  bot: ServerBotView | null;
}

export interface DingTalkBindInput {
  clientId: string;
  clientSecret: string;
  robotCode?: string;
  allowlist?: string[];
}

export interface FeishuBindInput {
  appId: string;
  appSecret: string;
  domain?: "feishu" | "lark";
  allowlist?: string[];
}

export type ServerBotMessageToolCall = BotMessageToolCall;

export interface ServerBotMessage {
  id: string;
  ts: string;
  role: "user" | "bot";
  channel: string;
  sender: string;
  text: string;
  images?: BotMessageImage[];
  context?: BotMessageContext;
  reasoning?: string;
  meta?: string;
  tools?: ServerBotMessageToolCall[];
  blocks?: BotMessageBlock[];
  turnMeta?: BotTurnMeta;
  scopedDirs?: string[];
  collab?: BotCollabSummary;
  eventKind?: BotMessageEventKind;
  wakeSource?: BotWakeSource;
  threadTaskId?: string;
  sourceMeta?: BotMessageSourceMeta;
}

export interface BotQueueStateResponse {
  items: BotQueuedMessage[];
  pausedReason: BotQueuePauseReason | null;
}

export type ServerLogLevel = "debug" | "info" | "warn" | "error";

export interface ServerLogRecord {
  ts: string;
  level: ServerLogLevel;
  module: string;
  msg: string;
  requestId?: string;
  botId?: string;
  projectId?: string;
  channel?: string;
  turnId?: string;
  [key: string]: unknown;
}

export interface FetchBotLogsOptions {
  level?: ServerLogLevel;
  limit?: number;
}

export interface DevTailorPairCodeResponse {
  code: string;
  connectCode: string;
  host: string;
  port: number;
  expiresAt: number;
}

async function botFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const hasBody = init?.body !== undefined;
  const res = await fetch(apiUrl(path), {
    ...init,
    credentials: credentialsMode(),
    headers: {
      ...(hasBody ? { "Content-Type": "application/json" } : {}),
      ...authHeaders(),
      ...(init?.headers ?? {}),
    },
  });
  return await unwrapApiResponse<T>(res);
}

export async function fetchServerBots(): Promise<{
  supported: boolean;
  bots: ServerBotView[];
  workspaces: WorkspaceSummary[];
}> {
  try {
    const res = await fetch(apiUrl("/bots"), {
      credentials: credentialsMode(),
      headers: authHeaders(),
    });
    const data = await unwrapApiResponse<{
      bots: ServerBotView[];
      workspaces?: WorkspaceSummary[];
    }>(res);
    emitAuthState(false);
    return {
      supported: true,
      bots: data.bots,
      workspaces: data.workspaces ?? [],
    };
  } catch {
    return { supported: false, bots: [], workspaces: [] };
  }
}

export async function apiFetchWorkspaces(): Promise<WorkspaceSummary[]> {
  const data = await botFetch<{ workspaces: WorkspaceSummary[] }>("/workspaces");
  return data.workspaces;
}

export async function apiCreateWorkspace(input: WorkspaceDraft): Promise<WorkspaceRecord> {
  const data = await botFetch<{ workspace: WorkspaceRecord }>("/workspaces", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return data.workspace;
}

export async function apiUpdateWorkspace(
  workspaceId: string,
  patch: Partial<WorkspaceDraft>,
): Promise<WorkspaceRecord> {
  const data = await botFetch<{ workspace: WorkspaceRecord }>(
    `/workspaces/${encodeURIComponent(workspaceId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(patch),
    },
  );
  return data.workspace;
}

export async function apiDeleteWorkspace(
  workspaceId: string,
): Promise<{ deleted: true; workspaceId: string }> {
  return await botFetch<{ deleted: true; workspaceId: string }>(
    `/workspaces/${encodeURIComponent(workspaceId)}`,
    { method: "DELETE" },
  );
}

export async function apiGetBot(botId: string): Promise<ServerBotView> {
  const data = await botFetch<{ bot: ServerBotView }>(`/bots/${encodeURIComponent(botId)}`);
  return data.bot;
}

export async function apiCreateBot(draft: BotApiDraft): Promise<ServerBotView> {
  const data = await botFetch<{ bot: ServerBotView }>("/bots", {
    method: "POST",
    body: JSON.stringify(draft),
  });
  return data.bot;
}

export async function apiUpdateBot(botId: string, patch: Partial<BotApiDraft>): Promise<ServerBotView> {
  const data = await botFetch<{ bot: ServerBotView }>(`/bots/${encodeURIComponent(botId)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
  return data.bot;
}

export async function apiDeleteBot(botId: string): Promise<DeleteBotResponse> {
  return await botFetch<DeleteBotResponse>(`/bots/${encodeURIComponent(botId)}`, {
    method: "DELETE",
  });
}

export async function apiStartBot(botId: string): Promise<ServerBotView> {
  const data = await botFetch<{ bot: ServerBotView }>(`/bots/${encodeURIComponent(botId)}/start`, {
    method: "POST",
  });
  return data.bot;
}

export async function apiStopBot(botId: string): Promise<ServerBotView> {
  const data = await botFetch<{ bot: ServerBotView }>(`/bots/${encodeURIComponent(botId)}/stop`, {
    method: "POST",
  });
  return data.bot;
}

export async function apiFetchBotMessages(
  botId: string,
  limit = 200,
  projectId?: string,
): Promise<ServerBotMessage[]> {
  const params = new URLSearchParams({ limit: String(limit) });
  if (projectId) params.set("projectId", projectId);
  const data = await botFetch<{ messages: ServerBotMessage[] }>(
    `/bots/${encodeURIComponent(botId)}/messages?${params.toString()}`,
  );
  return data.messages;
}

export async function apiFetchBotLogs(
  botId: string,
  opts?: FetchBotLogsOptions,
): Promise<ServerLogRecord[]> {
  const params = new URLSearchParams();
  if (opts?.level) params.set("level", opts.level);
  if (opts?.limit !== undefined) params.set("limit", String(opts.limit));
  const qs = params.toString();
  const suffix = qs ? `?${qs}` : "";
  const data = await botFetch<{ logs: ServerLogRecord[] }>(
    `/bots/${encodeURIComponent(botId)}/logs${suffix}`,
  );
  return data.logs;
}

export async function apiBrowseDirs(dirPath?: string): Promise<BrowseDirsResponse> {
  const qs = dirPath ? `?path=${encodeURIComponent(dirPath)}` : "";
  return await botFetch<BrowseDirsResponse>(`/bots/fs/browse${qs}`);
}

export async function apiFetchBotProjects(botId: string): Promise<BotProjectsResponse> {
  return await botFetch<BotProjectsResponse>(
    `/bots/${encodeURIComponent(botId)}/projects`,
  );
}

export async function apiAddBotProject(
  botId: string,
  input: { name?: string; workingDir: string; activate?: boolean },
): Promise<ServerBotView> {
  const data = await botFetch<{ bot: ServerBotView }>(`/bots/${encodeURIComponent(botId)}/projects`, {
    method: "POST",
    body: JSON.stringify(input),
  });
  return data.bot;
}

export async function apiUpdateBotProject(
  botId: string,
  projectId: string,
  patch: { name?: string; workingDir?: string },
): Promise<ServerBotView> {
  const data = await botFetch<{ bot: ServerBotView }>(
    `/bots/${encodeURIComponent(botId)}/projects/${encodeURIComponent(projectId)}`,
    { method: "PATCH", body: JSON.stringify(patch) },
  );
  return data.bot;
}

export async function apiDeleteBotProject(botId: string, projectId: string): Promise<ServerBotView> {
  const data = await botFetch<{ bot: ServerBotView }>(
    `/bots/${encodeURIComponent(botId)}/projects/${encodeURIComponent(projectId)}`,
    { method: "DELETE" },
  );
  return data.bot;
}

export async function apiActivateBotProject(botId: string, projectId: string): Promise<ServerBotView> {
  const data = await botFetch<{ bot: ServerBotView }>(
    `/bots/${encodeURIComponent(botId)}/projects/${encodeURIComponent(projectId)}/activate`,
    { method: "POST" },
  );
  return data.bot;
}

export async function apiSetBotSelectedProjects(
  botId: string,
  selectedProjectIds: string[],
): Promise<ServerBotView> {
  const data = await botFetch<{ bot: ServerBotView }>(
    `/bots/${encodeURIComponent(botId)}/projects/selection`,
    {
      method: "PUT",
      body: JSON.stringify({ selectedProjectIds }),
    },
  );
  return data.bot;
}

export async function apiFetchBlackboard(workspaceId?: string): Promise<BlackboardResponse> {
  const qs = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
  return await botFetch<BlackboardResponse>(`/bots/blackboard${qs}`);
}

export async function apiFetchBotMailbox(
  botId: string,
  status: "unread" | "read" | "all" = "all",
  limit = 50,
): Promise<{ unreadCount: number; messages: BotMailboxMessage[] }> {
  return await botFetch<{ unreadCount: number; messages: BotMailboxMessage[] }>(
    `/bots/${encodeURIComponent(botId)}/mailbox?status=${status}&limit=${limit}`,
  );
}

export async function apiSendBotMail(
  fromBotId: string,
  input: {
    to: string;
    kind?: MailboxMessageKind;
    subject?: string;
    body: string;
    taskId?: string;
    guidedDirs?: string[];
    autoWake?: boolean;
  },
): Promise<{ message: BotMailboxMessage; autoWakeScheduled: boolean; wakeSkippedReason?: string }> {
  return await botFetch<{
    message: BotMailboxMessage;
    autoWakeScheduled: boolean;
    wakeSkippedReason?: string;
  }>(`/bots/${encodeURIComponent(fromBotId)}/mailbox/send`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function apiMarkBotMailRead(
  botId: string,
  messageIds?: string[],
): Promise<{ markedCount: number; unreadCount: number }> {
  return await botFetch<{ markedCount: number; unreadCount: number }>(
    `/bots/${encodeURIComponent(botId)}/mailbox/read`,
    {
      method: "POST",
      body: JSON.stringify({ ...(messageIds ? { messageIds } : {}) }),
    },
  );
}

export async function apiFetchSwarmTasks(filter?: {
  workspaceId?: string;
  assigneeBotId?: string;
  status?: SwarmTaskStatus;
}): Promise<{ tasks: SwarmTaskRecord[] }> {
  const params = new URLSearchParams();
  if (filter?.workspaceId) params.set("workspaceId", filter.workspaceId);
  if (filter?.assigneeBotId) params.set("assigneeBotId", filter.assigneeBotId);
  if (filter?.status) params.set("status", filter.status);
  const qs = params.toString();
  return await botFetch<{ tasks: SwarmTaskRecord[] }>(`/bots/tasks${qs ? `?${qs}` : ""}`);
}

export async function apiCreateSwarmTask(input: {
  workspaceId?: string;
  callerBotId?: string;
  title: string;
  description?: string;
  acceptance?: string;
  assignee: string;
  guidedDirs?: string[];
  notifyAssignee?: boolean;
}): Promise<{ task: SwarmTaskRecord }> {
  return await botFetch<{ task: SwarmTaskRecord }>("/bots/tasks", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function apiUpdateSwarmTask(
  taskId: string,
  patch: { status?: SwarmTaskStatus; resultSummary?: string },
): Promise<{ task: SwarmTaskRecord }> {
  return await botFetch<{ task: SwarmTaskRecord }>(`/bots/tasks/${encodeURIComponent(taskId)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export async function apiCollaborateWithBot(
  botId: string,
  input: {
    toBotId: string;
    mode: "consult" | "delegate_edit";
    goal: string;
    scopedDirs?: string[];
    acceptance?: string;
  },
): Promise<PeerCollabResponse["collaboration"]> {
  const data = await botFetch<PeerCollabResponse>(
    `/bots/${encodeURIComponent(botId)}/collaborate`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
  return data.collaboration;
}

export type BotStreamEvent =
  | { type: "start"; botId: string }
  | { type: "delta"; text: string }
  | { type: "reasoning_delta"; text: string }
  | { type: "tool_start"; toolId: string; name: string }
  | { type: "tool_end"; toolId: string; ok: boolean }
  | { type: "done"; finalText: string; sessionId?: string }
  | { type: "error"; code?: string; message: string };

export async function uploadBotImage(botId: string, file: File): Promise<BotMessageImage> {
  const form = new FormData();
  form.append("file", file);
  const res = await fetch(apiUrl(`/bots/${encodeURIComponent(botId)}/media`), {
    method: "POST",
    credentials: credentialsMode(),
    headers: authHeaders(),
    body: form,
  });
  const data = await unwrapApiResponse<{ image: BotMessageImage }>(res);
  return data.image;
}

export async function apiStreamBotMessage(
  botId: string,
  text: string,
  onEvent: (ev: BotStreamEvent) => void,
  signal?: AbortSignal,
  directPolicy?: DirectChatPolicy,
  images?: ReadonlyArray<BotMessageImage | BotMessageImageInputRef>,
): Promise<void> {
  const imageRefs = toBotMessageImageRefs(images);
  const res = await fetch(apiUrl(`/bots/${encodeURIComponent(botId)}/chat/stream`), {
    method: "POST",
    credentials: credentialsMode(),
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({
      text,
      ...(directPolicy ? { directPolicy } : {}),
      ...(imageRefs.length > 0 ? { images: imageRefs } : {}),
    }),
    signal,
  });

  if (!res.ok) {
    await unwrapApiResponse<never>(res);
  }
  if (!res.body) {
    throw new HubApiClientError({
      status: res.status,
      code: "INVALID_RESPONSE",
      message: "Empty stream body",
      requestId: res.headers.get("X-Request-Id")?.trim() ?? "",
    });
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const chunks = buf.split("\n\n");
    buf = chunks.pop() ?? "";
    for (const chunk of chunks) {
      for (const line of chunk.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const raw = line.slice(5).trim();
        if (!raw) continue;
        try {
          onEvent(JSON.parse(raw) as BotStreamEvent);
        } catch {
          // ignore partial JSON
        }
      }
    }
  }
}

export async function apiInterruptBot(botId: string): Promise<InterruptBotResponse> {
  return await botFetch<InterruptBotResponse>(
    `/bots/${encodeURIComponent(botId)}/interrupt`,
    { method: "POST" },
  );
}

export interface BotWsToolCall {
  toolId: string;
  name: string;
  status: "running" | "done" | "error";
  summary?: string;
  durationMs?: number;
}

export type BotWsEvent =
  | {
      type: "connected";
      botId: string;
      activeTurn: null | {
        turnId?: string;
        startedAt?: number;
        channel: string;
        text: string;
        reasoning?: string;
        tools: BotWsToolCall[];
        blocks?: BotMessageBlock[];
        internal?: boolean;
        statusLabel?: string;
        stopping?: boolean;
      };
      queuedMessages?: BotQueuedMessage[];
      queuePausedReason?: BotQueuePauseReason | null;
      seq?: number;
    }
  | {
      type: "turn_start";
      botId: string;
      channel: string;
      turnId?: string;
      startedAt?: number;
      userMessage?: ServerBotMessage;
      internal?: boolean;
      statusLabel?: string;
      seq?: number;
    }
  | { type: "delta"; botId: string; text: string; seq?: number }
  | { type: "reasoning_delta"; botId: string; text: string; seq?: number }
  | { type: "tool_start"; botId: string; toolId: string; name: string; seq?: number }
  | { type: "tool_update"; botId: string; toolId: string; name: string; summary: string; seq?: number }
  | {
      type: "tool_end";
      botId: string;
      toolId: string;
      name: string;
      ok: boolean;
      summary?: string;
      durationMs?: number;
      seq?: number;
    }
  | { type: "turn_stopping"; botId: string; turnId?: string; seq?: number }
  | { type: "turn_end"; botId: string; botMessage: ServerBotMessage; seq?: number }
  | {
      type: "queue_updated";
      botId: string;
      items: BotQueuedMessage[];
      pausedReason: BotQueuePauseReason | null;
      seq?: number;
    }
  | {
      type: "project_switched";
      botId: string;
      activeProjectId: string;
      selectedProjectIds?: string[];
      projects: ServerBotProject[];
      seq?: number;
    }
  | { type: "mailbox_updated"; botId: string; unreadMailCount: number; seq?: number }
  | { type: "context_usage"; botId: string; usage: BotContextUsage | null; seq?: number }
  | {
      type: "context_reset";
      botId: string;
      message: ServerBotMessage;
      handoff?: BotHandoffSummary;
      seq?: number;
    }
  | { type: "memory_updated"; botId: string; seq?: number }
  | { type: "error"; botId: string; code: string; message: string; seq?: number }
  | { type: "pong" };

export interface BotWsHandlers {
  onEvent: (event: BotWsEvent) => void;
  onConnectionChange?: (state: "connecting" | "connected" | "reconnecting" | "closed") => void;
  onReconnect?: () => void;
  onSeqGap?: (expectedSeq: number, receivedSeq: number) => void;
  onAuthError?: () => void;
  baseRetryMs?: number;
  maxRetryMs?: number;
  random?: () => number;
}

export interface BotWsHandle {
  send: (
    text: string,
    deliveryMode?: "queue" | "steer",
    directPolicy?: DirectChatPolicy,
    images?: ReadonlyArray<BotMessageImage | BotMessageImageInputRef>,
  ) => boolean;
  interrupt: () => boolean;
  cancelQueue: (queueId: string) => boolean;
  clearQueue: () => boolean;
  resumeQueue: () => boolean;
  sendQueueNow: (queueId: string) => boolean;
  close: () => void;
}

export async function enqueueBotMessage(
  botId: string,
  text: string,
  deliveryMode?: "queue" | "steer",
  directPolicy?: DirectChatPolicy,
  images?: ReadonlyArray<BotMessageImage | BotMessageImageInputRef>,
): Promise<BotQueueStateResponse> {
  const imageRefs = toBotMessageImageRefs(images);
  return await botFetch<BotQueueStateResponse>(
    `/bots/${encodeURIComponent(botId)}/queue`,
    {
      method: "POST",
      body: JSON.stringify({
        text,
        ...(deliveryMode ? { deliveryMode } : {}),
        ...(directPolicy ? { directPolicy } : {}),
        ...(imageRefs.length > 0 ? { images: imageRefs } : {}),
      }),
    },
  );
}

export interface BotEscalationPayload {
  messageId?: string;
  subject?: string;
  summary?: string;
  deliveryMode?: "wakeup" | "passive";
}

export interface BotEscalationChainItem {
  botId: string;
  name: string;
  tier: BotRoleTier;
}

export interface BotEscalationResponse {
  mail: BotMailboxMessage;
  delivered: boolean;
  waking: boolean;
  superiorBotId: string;
  superiorBotName: string;
  superiorTier: BotRoleTier;
  chain: BotEscalationChainItem[];
}

export async function escalateBotMessage(
  botId: string,
  payload: BotEscalationPayload,
): Promise<BotEscalationResponse> {
  return await botFetch<BotEscalationResponse>(
    `/bots/${encodeURIComponent(botId)}/escalate`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );
}

export async function apiCancelQueuedMessage(
  botId: string,
  queueId: string,
): Promise<BotQueueStateResponse> {
  return await botFetch<BotQueueStateResponse>(
    `/bots/${encodeURIComponent(botId)}/queue/${encodeURIComponent(queueId)}`,
    { method: "DELETE" },
  );
}

export async function apiClearQueuedMessages(botId: string): Promise<BotQueueStateResponse> {
  return await botFetch<BotQueueStateResponse>(
    `/bots/${encodeURIComponent(botId)}/queue`,
    { method: "DELETE" },
  );
}

export async function apiResumeQueuedMessages(botId: string): Promise<BotQueueStateResponse> {
  return await botFetch<BotQueueStateResponse>(
    `/bots/${encodeURIComponent(botId)}/queue/resume`,
    { method: "POST" },
  );
}

export async function apiSendQueuedMessageNow(
  botId: string,
  queueId: string,
): Promise<BotQueueStateResponse> {
  return await botFetch<BotQueueStateResponse>(
    `/bots/${encodeURIComponent(botId)}/queue/${encodeURIComponent(queueId)}/send-now`,
    { method: "POST" },
  );
}

const TERMINAL_WS_CLOSE_CODES = new Set([4001, 4004, 4401, 4404]);
const AUTH_WS_CLOSE_CODES = new Set([4001, 4401]);

export function connectBotWs(botId: string, handlers: BotWsHandlers): BotWsHandle {
  const baseRetryMs = Math.max(10, handlers.baseRetryMs ?? 1_000);
  const maxRetryMs = Math.max(baseRetryMs, handlers.maxRetryMs ?? 15_000);
  const random = handlers.random ?? Math.random;

  let socket: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let reconnectAttempt = 0;
  let lastSeq: number | null = null;
  let disposed = false;

  const clearSocketTimers = () => {
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = null;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
  };

  const transmit = (payload: object) => {
    if (socket?.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(payload));
    return true;
  };

  const stopAsTerminal = (isAuthFailure: boolean) => {
    disposed = true;
    clearSocketTimers();
    if (isAuthFailure) {
      emitAuthState(true, "会话已过期，请重新登录");
      handlers.onAuthError?.();
    }
    handlers.onConnectionChange?.("closed");
  };

  const open = () => {
    if (disposed || typeof WebSocket === "undefined") return;
    if (isAuthRequired()) {
      stopAsTerminal(true);
      return;
    }

    handlers.onConnectionChange?.(reconnectAttempt ? "reconnecting" : "connecting");
    const isHttps = typeof window !== "undefined" && window.location.protocol === "https:";
    const isFile = typeof window !== "undefined" && window.location.protocol === "file:";
    const protocol = isHttps ? "wss:" : "ws:";
    const host =
      typeof window === "undefined" || isFile || !window.location.host
        ? "localhost:9900"
        : window.location.host;
    const params = new URLSearchParams({ bot: botId });
    const token = getDashboardBearerToken();
    if (token) params.set("token", token);

    const currentSocket = new WebSocket(`${protocol}//${host}/ws?${params.toString()}`);
    socket = currentSocket;

    currentSocket.onopen = () => {
      if (disposed || socket !== currentSocket) return;
      const wasReconnect = reconnectAttempt > 0;
      reconnectAttempt = 0;
      lastSeq = null;
      handlers.onConnectionChange?.("connected");
      if (wasReconnect) {
        handlers.onReconnect?.();
      }
      pingTimer = setInterval(() => transmit({ type: "ping" }), 25_000);
    };

    currentSocket.onmessage = (message) => {
      if (disposed || socket !== currentSocket) return;
      try {
        const parsed = JSON.parse(String(message.data)) as BotWsEvent;
        if (parsed.type !== "pong" && typeof parsed.seq === "number" && Number.isFinite(parsed.seq)) {
          if (lastSeq !== null && parsed.seq > lastSeq + 1) {
            handlers.onSeqGap?.(lastSeq + 1, parsed.seq);
          }
          if (lastSeq === null || parsed.seq > lastSeq) {
            lastSeq = parsed.seq;
          }
        }
        handlers.onEvent(parsed);
      } catch {
        // ignore malformed frames
      }
    };

    currentSocket.onerror = () => {
      if (socket === currentSocket) {
        currentSocket.close();
      }
    };

    currentSocket.onclose = (ev) => {
      if (socket !== currentSocket) return;
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = null;
      socket = null;
      if (disposed) return;

      const closeCode = typeof ev?.code === "number" ? ev.code : 0;
      if (TERMINAL_WS_CLOSE_CODES.has(closeCode)) {
        stopAsTerminal(AUTH_WS_CLOSE_CODES.has(closeCode));
        return;
      }

      if (isAuthRequired()) {
        stopAsTerminal(true);
        return;
      }

      reconnectAttempt += 1;
      handlers.onConnectionChange?.("reconnecting");
      const delay = computeBackoffWithJitter(baseRetryMs, maxRetryMs, reconnectAttempt, random);
      reconnectTimer = setTimeout(open, delay);
    };
  };

  open();
  return {
    send: (text, deliveryMode, directPolicy, images) => {
      const imageRefs = toBotMessageImageRefs(images);
      return transmit({
        type: "send",
        text,
        ...(deliveryMode ? { deliveryMode } : {}),
        ...(directPolicy ? { directPolicy } : {}),
        ...(imageRefs.length > 0 ? { images: imageRefs } : {}),
      });
    },
    interrupt: () => transmit({ type: "interrupt" }),
    cancelQueue: (queueId) => transmit({ type: "queue_cancel", queueId }),
    clearQueue: () => transmit({ type: "queue_clear" }),
    resumeQueue: () => transmit({ type: "queue_resume" }),
    sendQueueNow: (queueId) => transmit({ type: "queue_send_now", queueId }),
    close: () => {
      if (disposed) return;
      disposed = true;
      clearSocketTimers();
      handlers.onConnectionChange?.("closed");
      const current = socket;
      socket = null;
      current?.close();
    },
  };
}

// ── Per-Bot Four-Channel Binding & Management APIs ──────────────────────────

export async function apiStartWechatQr(botId: string): Promise<WechatQrStartResponse> {
  return await botFetch<WechatQrStartResponse>(
    `/bots/${encodeURIComponent(botId)}/channels/wechat/qr`,
    { method: "POST" },
  );
}

export async function apiPollWechatQr(
  botId: string,
  qrSessionId: string,
): Promise<WechatQrPollResponse> {
  return await botFetch<WechatQrPollResponse>(
    `/bots/${encodeURIComponent(botId)}/channels/wechat/qr/${encodeURIComponent(qrSessionId)}`,
  );
}

export async function apiBindDingTalk(
  botId: string,
  input: DingTalkBindInput,
): Promise<ServerBotView> {
  const data = await botFetch<{ bot: ServerBotView }>(
    `/bots/${encodeURIComponent(botId)}/channels/dingtalk/bind`,
    { method: "POST", body: JSON.stringify(input) },
  );
  return data.bot;
}

export async function apiBindFeishu(
  botId: string,
  input: FeishuBindInput,
): Promise<ServerBotView> {
  const data = await botFetch<{ bot: ServerBotView }>(
    `/bots/${encodeURIComponent(botId)}/channels/feishu/bind`,
    { method: "POST", body: JSON.stringify(input) },
  );
  return data.bot;
}

export async function apiUpdateChannelAllowlist(
  botId: string,
  type: BotChannelType,
  allowlist: string[],
): Promise<ServerBotView> {
  const data = await botFetch<{ bot: ServerBotView }>(
    `/bots/${encodeURIComponent(botId)}/channels/${encodeURIComponent(type)}/allowlist`,
    { method: "PUT", body: JSON.stringify({ allowlist }) },
  );
  return data.bot;
}

export async function apiGenerateDevTailorPairCode(
  botId: string,
): Promise<DevTailorPairCodeResponse> {
  return await botFetch<DevTailorPairCodeResponse>(
    `/bots/${encodeURIComponent(botId)}/channels/devtailor/pair-code`,
    { method: "POST" },
  );
}

export async function apiRevokeDevTailorToken(
  botId: string,
  tokenId: string,
): Promise<ServerBotView> {
  const data = await botFetch<{ bot: ServerBotView }>(
    `/bots/${encodeURIComponent(botId)}/channels/devtailor/tokens/${encodeURIComponent(tokenId)}`,
    { method: "DELETE" },
  );
  return data.bot;
}

export async function apiUnbindChannel(
  botId: string,
  type: BotChannelType,
): Promise<ServerBotView> {
  const data = await botFetch<{ bot: ServerBotView }>(
    `/bots/${encodeURIComponent(botId)}/channels/${encodeURIComponent(type)}`,
    { method: "DELETE" },
  );
  return data.bot;
}

// ── Per-Bot Bionic Tiered Memory API (`contract/bot-memory-v1`) ─────────────

export const BOT_MEMORY_MAX_SOUL_CHARS = 4000;
export const BOT_MEMORY_MAX_FACT_CHARS = 500;
export const BOT_MEMORY_MAX_JOURNAL_ENTRY_CHARS = 500;

export type BotMemoryFactStatus = "active" | "archived";
export type BotMemoryFactSource = "user" | "bot" | "sleep" | "revived";
export type BotMemoryArchiveReason =
  | "decayed"
  | "superseded"
  | "cap_evicted"
  | "forgotten"
  | "merged";
export type BotMemoryHistoryKind =
  | "soul_updated"
  | "fact_added"
  | "fact_updated"
  | "fact_archived"
  | "fact_revived"
  | "journal_appended"
  | "sleep_consolidated"
  | "undo";
export type BotMemoryActor = "user" | "bot" | "sleep";

export interface BotMemoryFact {
  id: string;
  text: string;
  pinned: boolean;
  strength: number;
  halfLifeDays: number;
  createdAt: string;
  updatedAt: string;
  lastRecalledAt: string;
  recallCount: number;
  status: BotMemoryFactStatus;
  source: BotMemoryFactSource;
  archivedAt?: string;
  archivedReason?: BotMemoryArchiveReason;
  supersededBy?: string;
}

export interface BotMemoryFactView extends BotMemoryFact {
  effectiveStrength: number;
  daysSinceRecall: number;
}

export interface BotMemoryJournalDay {
  date: string;
  entries: string[];
  lineCount: number;
}

export interface BotMemoryHistoryView {
  id: string;
  ts: string;
  kind: BotMemoryHistoryKind;
  actor: BotMemoryActor;
  summary: string;
  canUndo: boolean;
  undoneAt?: string;
}

export interface BotMemorySleepInfo {
  lastSleepAt?: string;
  lastSleepDate?: string;
  lastSleepSummary?: string;
  quietHoursEnabled: boolean;
  inQuietHours: boolean;
  llmAvailable: boolean;
}

export interface BotMemoryStats {
  activeCount: number;
  pinnedCount: number;
  fadingSoonCount: number;
  archivedCount: number;
  todayJournalCount: number;
}

export interface BotMemorySnapshot {
  botId: string;
  soul: string;
  maxActiveFacts: number;
  fadeThreshold: number;
  activeFacts: BotMemoryFactView[];
  archivedFacts: BotMemoryFactView[];
  recentJournals: BotMemoryJournalDay[];
  history: BotMemoryHistoryView[];
  sleep: BotMemorySleepInfo;
  stats: BotMemoryStats;
}

export interface BotMemorySleepReport {
  botId: string;
  ranAt: string;
  mode: "llm_and_decay" | "decay_only" | "skipped";
  skippedReason?: "no_changes" | "already_slept_today" | "hub_locked" | "busy";
  promotedCount: number;
  mergedCount: number;
  supersededCount: number;
  decayedCount: number;
  evictedCount: number;
  rejectedBlockedCount?: number;
  unsafeBlockedCount?: number;
  lossCapTriggered: boolean;
  summary: string;
  modelUsed?: string;
  fallbackReason?: string;
}

export type BotMemoryStrengthTier = "pinned" | "strong" | "fading";

export interface BotMemoryStrengthDisplay {
  tier: BotMemoryStrengthTier;
  percent: number;
  barColor: string;
  label: string;
}

export function classifyBotMemoryStrength(
  fact: Pick<BotMemoryFactView, "pinned" | "effectiveStrength">,
): BotMemoryStrengthDisplay {
  if (fact.pinned) {
    return {
      tier: "pinned",
      percent: 100,
      barColor: "#0071E3",
      label: "永久",
    };
  }
  const raw = Number.isFinite(fact.effectiveStrength) ? fact.effectiveStrength : 0;
  const clamped = Math.max(0, Math.min(1, raw));
  const percent = Math.round(clamped * 100);
  if (clamped < 0.5) {
    return {
      tier: "fading",
      percent,
      barColor: "#D97706",
      label: `${percent}%`,
    };
  }
  return {
    tier: "strong",
    percent,
    barColor: "#0071E3",
    label: `${percent}%`,
  };
}

export function formatBotMemoryArchiveReason(reason?: BotMemoryArchiveReason): string {
  switch (reason) {
    case "decayed":
      return "自然淡忘";
    case "superseded":
      return "已被替代";
    case "cap_evicted":
      return "空间淘汰";
    case "forgotten":
      return "手动遗忘";
    case "merged":
      return "合并归档";
    default:
      return "已归档";
  }
}

export function formatBotMemoryHistoryKind(kind: BotMemoryHistoryKind): string {
  switch (kind) {
    case "soul_updated":
      return "更新人格";
    case "fact_added":
      return "新增记忆";
    case "fact_updated":
      return "编辑记忆";
    case "fact_archived":
      return "归档记忆";
    case "fact_revived":
      return "复活记忆";
    case "journal_appended":
      return "记录日记";
    case "sleep_consolidated":
      return "睡眠整理";
    case "undo":
      return "撤销操作";
  }
}

export function formatBotMemorySleepReport(report: BotMemorySleepReport): {
  headline: string;
  detail: string;
  tone: "neutral" | "blue" | "amber";
} {
  if (report.mode === "skipped") {
    const reasonText =
      report.skippedReason === "no_changes"
        ? "暂无新增日记或待衰减记忆"
        : report.skippedReason === "already_slept_today"
          ? "今日已完成睡眠整理"
          : report.skippedReason === "hub_locked"
            ? "Hub 已锁定，本次已跳过"
            : report.skippedReason === "busy"
              ? "Agent 正在执行回合，稍后再试"
              : "已跳过本次整理";
    return {
      headline: "无需整理",
      detail: report.summary?.trim() || reasonText,
      tone: "neutral",
    };
  }

  const parts: string[] = [];
  if (report.promotedCount > 0) parts.push(`提炼 ${report.promotedCount}`);
  if (report.mergedCount > 0) parts.push(`合并 ${report.mergedCount}`);
  if (report.supersededCount > 0) parts.push(`替代 ${report.supersededCount}`);
  if (report.decayedCount > 0) parts.push(`淡忘 ${report.decayedCount}`);
  if (report.evictedCount > 0) parts.push(`淘汰 ${report.evictedCount}`);
  const blockedTotal = (report.rejectedBlockedCount ?? 0) + (report.unsafeBlockedCount ?? 0);
  if (blockedTotal > 0) parts.push(`安全拦截 ${blockedTotal}`);

  const statsText = parts.length > 0 ? parts.join(" · ") : "记忆库保持清晰，无新增归档";
  const suffixParts: string[] = [];
  if (report.lossCapTriggered) suffixParts.push("触发 25% 安全保护");
  if (report.mode === "decay_only" && report.fallbackReason) {
    suffixParts.push(`仅数学衰减（${report.fallbackReason}）`);
  }

  const detail =
    suffixParts.length > 0 ? `${statsText}；${suffixParts.join("；")}` : statsText;

  return {
    headline: report.mode === "llm_and_decay" ? "睡眠整理完成" : "衰减整理完成",
    detail: report.summary?.trim() || detail,
    tone: report.lossCapTriggered ? "amber" : "blue",
  };
}

export function sortBotMemoryActiveFacts(facts: BotMemoryFactView[]): BotMemoryFactView[] {
  return [...facts].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (b.effectiveStrength !== a.effectiveStrength) {
      return b.effectiveStrength - a.effectiveStrength;
    }
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

export async function apiFetchBotMemory(botId: string): Promise<BotMemorySnapshot> {
  return await botFetch<BotMemorySnapshot>(
    `/bots/${encodeURIComponent(botId)}/memory`,
  );
}

export async function apiUpdateBotSoul(
  botId: string,
  soul: string,
): Promise<{ snapshot: BotMemorySnapshot }> {
  return await botFetch<{ snapshot: BotMemorySnapshot }>(
    `/bots/${encodeURIComponent(botId)}/memory/soul`,
    {
      method: "PUT",
      body: JSON.stringify({ soul }),
    },
  );
}

export async function apiAddBotMemoryFact(
  botId: string,
  input: { text: string; pinned?: boolean },
): Promise<{
  fact: BotMemoryFactView;
  deduplicated: boolean;
  similarFacts?: Array<{ id: string; text: string }>;
  snapshot: BotMemorySnapshot;
}> {
  return await botFetch<{
    fact: BotMemoryFactView;
    deduplicated: boolean;
    similarFacts?: Array<{ id: string; text: string }>;
    snapshot: BotMemorySnapshot;
  }>(`/bots/${encodeURIComponent(botId)}/memory/facts`, {
    method: "POST",
    body: JSON.stringify({
      text: input.text,
      ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
    }),
  });
}

export async function apiUpdateBotMemoryFact(
  botId: string,
  factId: string,
  patch: { text?: string; pinned?: boolean },
): Promise<{ fact: BotMemoryFactView; snapshot: BotMemorySnapshot }> {
  return await botFetch<{ fact: BotMemoryFactView; snapshot: BotMemorySnapshot }>(
    `/bots/${encodeURIComponent(botId)}/memory/facts/${encodeURIComponent(factId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(patch),
    },
  );
}

export async function apiDeleteBotMemoryFact(
  botId: string,
  factId: string,
  opts?: { permanent?: boolean },
): Promise<{ snapshot: BotMemorySnapshot }> {
  const qs = opts?.permanent ? "?permanent=true" : "";
  return await botFetch<{ snapshot: BotMemorySnapshot }>(
    `/bots/${encodeURIComponent(botId)}/memory/facts/${encodeURIComponent(factId)}${qs}`,
    { method: "DELETE" },
  );
}

export async function apiReviveBotMemoryFact(
  botId: string,
  factId: string,
): Promise<{ fact: BotMemoryFactView; snapshot: BotMemorySnapshot }> {
  return await botFetch<{ fact: BotMemoryFactView; snapshot: BotMemorySnapshot }>(
    `/bots/${encodeURIComponent(botId)}/memory/facts/${encodeURIComponent(factId)}/revive`,
    { method: "POST" },
  );
}

export async function apiAppendBotMemoryJournal(
  botId: string,
  entry: string,
): Promise<{ date: string; entry: string; snapshot: BotMemorySnapshot }> {
  return await botFetch<{ date: string; entry: string; snapshot: BotMemorySnapshot }>(
    `/bots/${encodeURIComponent(botId)}/memory/journal`,
    {
      method: "POST",
      body: JSON.stringify({ entry }),
    },
  );
}

export async function apiRunBotMemorySleep(
  botId: string,
  opts?: { force?: boolean },
): Promise<{ report: BotMemorySleepReport; snapshot: BotMemorySnapshot }> {
  return await botFetch<{ report: BotMemorySleepReport; snapshot: BotMemorySnapshot }>(
    `/bots/${encodeURIComponent(botId)}/memory/sleep`,
    {
      method: "POST",
      body: JSON.stringify({ force: opts?.force ?? true }),
    },
  );
}

export async function apiUndoBotMemoryHistory(
  botId: string,
  historyId: string,
): Promise<{ undoneId: string; snapshot: BotMemorySnapshot }> {
  return await botFetch<{ undoneId: string; snapshot: BotMemorySnapshot }>(
    `/bots/${encodeURIComponent(botId)}/memory/history/${encodeURIComponent(historyId)}/undo`,
    { method: "POST" },
  );
}

// ── Per-Bot Context Reset, Compact & Session Handoff APIs (`contract/session-handoff-v1`) ──

export interface ResetBotContextResponse {
  handoff?: BotHandoffRecord;
  message: ServerBotMessage;
  bot: ServerBotView;
}

export interface CompactBotContextResponse {
  compacted: boolean;
  reply: string;
  unsupportedReason?: string;
  bot: ServerBotView;
}

export interface BotHandoffsListResponse {
  botId: string;
  pendingHandoffId?: string;
  handoffs: BotHandoffSummary[];
}

export async function apiResetBotContext(
  botId: string,
  input?: { mode?: BotHandoffMode; note?: string },
): Promise<ResetBotContextResponse> {
  return await botFetch<ResetBotContextResponse>(
    `/bots/${encodeURIComponent(botId)}/context/new`,
    {
      method: "POST",
      body: JSON.stringify({
        ...(input?.mode ? { mode: input.mode } : {}),
        ...(input?.note !== undefined && input.note.trim() ? { note: input.note.trim() } : {}),
      }),
    },
  );
}

export async function apiCompactBotContext(
  botId: string,
  input?: { instructions?: string },
): Promise<CompactBotContextResponse> {
  return await botFetch<CompactBotContextResponse>(
    `/bots/${encodeURIComponent(botId)}/context/compact`,
    {
      method: "POST",
      body: JSON.stringify({
        ...(input?.instructions !== undefined && input.instructions.trim()
          ? { instructions: input.instructions.trim() }
          : {}),
      }),
    },
  );
}

export async function apiFetchBotHandoffs(
  botId: string,
  limit?: number,
): Promise<BotHandoffsListResponse> {
  const qs = limit !== undefined ? `?limit=${encodeURIComponent(String(limit))}` : "";
  return await botFetch<BotHandoffsListResponse>(
    `/bots/${encodeURIComponent(botId)}/handoffs${qs}`,
  );
}

export async function apiFetchBotHandoffDetail(
  botId: string,
  handoffId: string,
): Promise<BotHandoffRecord> {
  const data = await botFetch<{ handoff: BotHandoffRecord }>(
    `/bots/${encodeURIComponent(botId)}/handoffs/${encodeURIComponent(handoffId)}`,
  );
  return data.handoff;
}
