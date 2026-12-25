/**
 * Hub-Bot Web — Per-Bot Management, Channels & Realtime Stream API Client
 */

import {
  HubApiClientError,
  apiUrl,
  authHeaders,
  credentialsMode,
  emitAuthState,
  getDashboardBearerToken,
  unwrapApiResponse,
} from "@/lib/auth-api";
import {
  toBotMessageImageRefs,
  type AgentFrameworkId,
  type BotBlackboardEntry,
  type BotChannelType,
  type BotCollabSummary,
  type BotFrameworkConfig,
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
  | { type: "error"; botId: string; code: string; message: string; seq?: number }
  | { type: "pong" };

export interface BotWsHandlers {
  onEvent: (event: BotWsEvent) => void;
  onConnectionChange?: (state: "connecting" | "connected" | "reconnecting" | "closed") => void;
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

export function connectBotWs(botId: string, handlers: BotWsHandlers): BotWsHandle {
  let socket: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let reconnectAttempt = 0;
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

  const open = () => {
    if (disposed || typeof window === "undefined") return;
    handlers.onConnectionChange?.(reconnectAttempt ? "reconnecting" : "connecting");
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const host = window.location.protocol === "file:" ? "localhost:9900" : window.location.host;
    const params = new URLSearchParams({ bot: botId });
    const token = getDashboardBearerToken();
    if (token) params.set("token", token);
    socket = new WebSocket(`${protocol}//${host}/ws?${params.toString()}`);
    socket.onopen = () => {
      reconnectAttempt = 0;
      handlers.onConnectionChange?.("connected");
      pingTimer = setInterval(() => transmit({ type: "ping" }), 25_000);
    };
    socket.onmessage = (message) => {
      try {
        handlers.onEvent(JSON.parse(String(message.data)) as BotWsEvent);
      } catch {
        // ignore malformed frames
      }
    };
    socket.onerror = () => socket?.close();
    socket.onclose = () => {
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = null;
      socket = null;
      if (disposed) return;
      reconnectAttempt += 1;
      handlers.onConnectionChange?.("reconnecting");
      const delay = Math.min(15_000, 1_000 * 2 ** (reconnectAttempt - 1));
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
      disposed = true;
      clearSocketTimers();
      handlers.onConnectionChange?.("closed");
      socket?.close();
      socket = null;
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
