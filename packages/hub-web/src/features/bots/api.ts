/**
 * Hub-Bot Web — Per-Bot Management, Channels & Realtime Stream API Client
 */

import {
  apiUrl,
  authHeaders,
  credentialsMode,
  emitAuthState,
  getDashboardBearerToken,
} from "@/lib/auth-api";
import type {
  AgentFrameworkId,
  BotChannelType,
  BotFrameworkConfig,
  BotMessageContext,
  BotMessageToolCall,
  BotModelOption,
  BotProject,
} from "./catalog";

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
  name: string;
  description: string;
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
  };
  projects?: ServerBotProject[];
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

export interface BotApiDraft {
  name: string;
  description?: string;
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
  bot?: ServerBotView;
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
  context?: BotMessageContext;
  reasoning?: string;
  meta?: string;
  tools?: ServerBotMessageToolCall[];
}

export interface DevTailorPairCodeResponse {
  code: string;
  connectCode: string;
  host: string;
  port: number;
  expiresAt: number;
}

async function botFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(apiUrl(path), {
    ...init,
    credentials: credentialsMode(),
    headers: {
      "Content-Type": "application/json",
      ...authHeaders(),
      ...(init?.headers ?? {}),
    },
  });
  if (res.status === 401) {
    emitAuthState(true);
  }
  const text = await res.text();
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 120)}`);
  }
  if (!res.ok || data.success === false) {
    const err = new Error(String(data.error || `HTTP ${res.status}`)) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return data as unknown as T;
}

export async function fetchServerBots(): Promise<{ supported: boolean; bots: ServerBotView[] }> {
  try {
    const res = await fetch(apiUrl("/bots"), {
      credentials: credentialsMode(),
      headers: authHeaders(),
    });
    if (res.status === 401) {
      emitAuthState(true);
      return { supported: false, bots: [] };
    }
    if (res.status === 404) {
      return { supported: false, bots: [] };
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    emitAuthState(false);
    const data = (await res.json()) as { success?: boolean; bots?: ServerBotView[] };
    return { supported: true, bots: data.bots ?? [] };
  } catch {
    return { supported: false, bots: [] };
  }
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

export async function apiDeleteBot(botId: string): Promise<void> {
  await botFetch(`/bots/${encodeURIComponent(botId)}`, { method: "DELETE" });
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
  const data = await botFetch<{ messages?: ServerBotMessage[] }>(
    `/bots/${encodeURIComponent(botId)}/messages?${params.toString()}`,
  );
  return data.messages ?? [];
}

export async function apiBrowseDirs(dirPath?: string): Promise<BrowseDirsResponse> {
  const qs = dirPath ? `?path=${encodeURIComponent(dirPath)}` : "";
  return await botFetch<BrowseDirsResponse>(`/bots/fs/browse${qs}`);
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

export type BotStreamEvent =
  | { type: "start"; botId: string }
  | { type: "delta"; text: string }
  | { type: "reasoning_delta"; text: string }
  | { type: "tool_start"; toolId: string; name: string }
  | { type: "tool_end"; toolId: string; ok: boolean }
  | { type: "done"; finalText: string; sessionId?: string }
  | { type: "error"; code?: string; message: string };

export async function apiStreamBotMessage(
  botId: string,
  text: string,
  onEvent: (ev: BotStreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch(apiUrl(`/bots/${encodeURIComponent(botId)}/chat/stream`), {
    method: "POST",
    credentials: credentialsMode(),
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ text }),
    signal,
  });

  if (!res.ok || !res.body) {
    const errText = await res.text().catch(() => "");
    throw new Error(errText || `HTTP ${res.status}`);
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

export async function apiInterruptBot(botId: string): Promise<void> {
  await botFetch(`/bots/${encodeURIComponent(botId)}/interrupt`, { method: "POST" });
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
        channel: string;
        text: string;
        reasoning?: string;
        tools: BotWsToolCall[];
        internal?: boolean;
        statusLabel?: string;
      };
    }
  | {
      type: "turn_start";
      botId: string;
      channel: string;
      userMessage?: ServerBotMessage;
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
  | { type: "turn_end"; botId: string; botMessage: ServerBotMessage }
  | { type: "project_switched"; botId: string; activeProjectId: string; projects: ServerBotProject[] }
  | { type: "error"; botId: string; code: string; message: string }
  | { type: "pong" };

export interface BotWsHandlers {
  onEvent: (event: BotWsEvent) => void;
  onConnectionChange?: (state: "connecting" | "connected" | "reconnecting" | "closed") => void;
}

export interface BotWsHandle {
  send: (text: string) => boolean;
  interrupt: () => boolean;
  close: () => void;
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
    send: (text) => transmit({ type: "send", text }),
    interrupt: () => transmit({ type: "interrupt" }),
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
