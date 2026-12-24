#!/usr/bin/env bun
/**
 * Antigravity Sidecar Bridge for DevTailor / Forge Hub
 *
 * Runs as an Antigravity-managed sidecar process:
 * 1. Polls Antigravity's local ConversationService for active desktop conversations
 *    (pinned first, then most recently updated, top N).
 * 2. Registers each selected conversation as a Hub WebSocket channel instance
 *    subscribed to `devtailor` (configurable via AGY_SIDECAR_CHANNELS).
 * 3. Forwards incoming Hub messages to the matching Antigravity conversation via
 *    `agentapi send-message --as-user <conversation_id> <content>` so the user can
 *    collaborate in the same desktop conversation while using the Chrome extension.
 */

if (!process.env.NO_PROXY) process.env.NO_PROXY = "127.0.0.1,localhost";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// ── Types ───────────────────────────────────────────────────────────────────

export interface AgyConversation {
  id: string;
  metadata?: {
    createTime?: string;
    projectId?: string;
    parentConversationId?: string;
    rootConversationId?: string;
    tags?: string[];
  };
  annotations?: {
    title?: string;
    tags?: string[];
    archived?: boolean;
    pinned?: boolean;
    starred?: boolean;
  };
  state?: {
    summary?: string;
    runState?: string;
    updateTime?: string;
  };
}

export interface SelectedConversation {
  id: string;
  instanceId: string;
  title: string;
  displayName: string;
  pinned: boolean;
  updatedAtMs: number;
}

export interface InboundHubMessage {
  type?: string;
  channel?: string;
  from?: string;
  fromId?: string;
  content?: string;
  raw?: Record<string, unknown>;
}

export interface SidecarConfig {
  hubUrl: string;
  hubDir: string;
  hubToken: string;
  lsAddress: string;
  csrfToken: string;
  agentapiExe: string;
  channels: string[];
  maxConversations: number;
  pollIntervalMs: number;
  requiredTag?: string;
  pinnedOnly: boolean;
}

export interface SendMessageResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type ListConversationsFn = () => Promise<AgyConversation[]>;
export type SendMessageFn = (conversationId: string, content: string) => Promise<SendMessageResult>;
export type LogFn = (level: "INFO" | "ERROR", msg: string) => void;

// ── Config Helpers ──────────────────────────────────────────────────────────

const DEFAULT_HUB_URL = "http://127.0.0.1:9900";
const DEFAULT_MAX_CONVERSATIONS = 5;
const DEFAULT_POLL_INTERVAL_MS = 15_000;
const MAX_TITLE_LENGTH = 60;
const LOG_MAX_SIZE = 1024 * 1024; // 1MB
const LOG_KEEP = 2;
const WS_RETRY_START_MS = 1_000;
const WS_RETRY_MAX_MS = 30_000;

export function readAuthToken(hubDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.HUB_API_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  try {
    const tokenFile = path.join(hubDir, "api-token");
    if (fs.existsSync(tokenFile)) {
      return fs.readFileSync(tokenFile, "utf-8").trim();
    }
  } catch {
    // caller logs auth failures if Hub returns 401
  }
  return "";
}

export function resolveAgentApiExe(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.ANTIGRAVITY_AGENTAPI_EXE?.trim();
  if (fromEnv) return fromEnv;
  const fromPath = Bun.which("agentapi");
  if (fromPath) return fromPath;
  return path.join(os.homedir(), ".gemini", "antigravity", "bin", "agentapi");
}

function parsePositiveInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

export function loadSidecarConfig(env: NodeJS.ProcessEnv = process.env): SidecarConfig {
  const hubDir = env.FORGE_HUB_DIR?.trim() || path.join(os.homedir(), ".forge-hub");
  const hubUrl = (env.FORGE_HUB_URL?.trim() || DEFAULT_HUB_URL).replace(/\/+$/, "");
  const channelsRaw = env.AGY_SIDECAR_CHANNELS?.trim() || "devtailor";
  const channels = channelsRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  return {
    hubUrl,
    hubDir,
    hubToken: readAuthToken(hubDir, env),
    lsAddress: (env.ANTIGRAVITY_LS_ADDRESS ?? "").trim(),
    csrfToken: (env.ANTIGRAVITY_CSRF_TOKEN ?? "").trim(),
    agentapiExe: resolveAgentApiExe(env),
    channels: channels.length > 0 ? channels : ["devtailor"],
    maxConversations: parsePositiveInt(env.AGY_SIDECAR_MAX_CONVERSATIONS, DEFAULT_MAX_CONVERSATIONS, 1, 20),
    pollIntervalMs: parsePositiveInt(env.AGY_SIDECAR_POLL_MS, DEFAULT_POLL_INTERVAL_MS, 2_000, 300_000),
    requiredTag: env.AGY_SIDECAR_TAG?.trim() || undefined,
    pinnedOnly: env.AGY_SIDECAR_PINNED_ONLY === "1" || env.AGY_SIDECAR_PINNED_ONLY === "true",
  };
}

// ── Pure Selection & Formatting ─────────────────────────────────────────────

export function makeInstanceId(conversationId: string): string {
  const safe = conversationId.replace(/[^A-Za-z0-9_-]/g, "");
  return `agy-${safe}`;
}

function parseTimeMs(value: string | undefined): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

export function formatConversationTitle(conv: AgyConversation): string {
  const raw = (conv.annotations?.title || conv.state?.summary || conv.id.slice(0, 8))
    .replace(/\s+/g, " ")
    .trim();
  if (!raw) return conv.id.slice(0, 8);
  return raw.length > MAX_TITLE_LENGTH ? `${raw.slice(0, MAX_TITLE_LENGTH - 1)}…` : raw;
}

export function formatDisplayName(conv: AgyConversation): string {
  const title = formatConversationTitle(conv);
  const pin = conv.annotations?.pinned ? "📌 " : "";
  return `[AGY] ${pin}${title}`;
}

export function selectConversations(
  conversations: AgyConversation[],
  opts: { maxConversations: number; requiredTag?: string; pinnedOnly?: boolean },
): SelectedConversation[] {
  const filtered = conversations.filter((conv) => {
    if (!conv.id) return false;
    if (conv.annotations?.archived) return false;
    if (conv.metadata?.parentConversationId) return false;
    if (opts.pinnedOnly && !conv.annotations?.pinned) return false;
    if (opts.requiredTag) {
      const tags = new Set([...(conv.metadata?.tags ?? []), ...(conv.annotations?.tags ?? [])]);
      if (!tags.has(opts.requiredTag)) return false;
    }
    return true;
  });

  const mapped: SelectedConversation[] = filtered.map((conv) => ({
    id: conv.id,
    instanceId: makeInstanceId(conv.id),
    title: formatConversationTitle(conv),
    displayName: formatDisplayName(conv),
    pinned: Boolean(conv.annotations?.pinned),
    updatedAtMs: parseTimeMs(conv.state?.updateTime) || parseTimeMs(conv.metadata?.createTime),
  }));

  mapped.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (a.updatedAtMs !== b.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
    return a.id.localeCompare(b.id);
  });

  return mapped.slice(0, opts.maxConversations);
}

export function formatInboundPrompt(msg: InboundHubMessage): string | null {
  if (msg.type !== "message" && msg.type !== "instance_message") {
    return null;
  }

  const channel = String(msg.channel ?? "").trim();
  const content = String(msg.content ?? "").trim();
  if (!channel || !content) return null;

  if (channel === "devtailor") {
    const kind = typeof msg.raw?.kind === "string" ? msg.raw.kind : "review";
    if (kind === "cancel") {
      return null;
    }

    const turnId = typeof msg.raw?.turn_id === "string" ? msg.raw.turn_id : "";
    const pageUrl = typeof msg.raw?.page_url === "string" ? msg.raw.page_url : "";
    const clientId = typeof msg.raw?.client_id === "string" ? msg.raw.client_id : "";

    const headerLines = [
      "[DevTailor Browser Review]",
      turnId ? `turn_id: ${turnId}` : "",
      pageUrl ? `page_url: ${pageUrl}` : "",
      clientId ? `client_id: ${clientId}` : "",
    ].filter(Boolean);

    const replyHint = turnId
      ? `请处理后通过 hub MCP 的 reply 工具回复用户（turn_id="${turnId}"，不要用 hub_reply）。`
      : "请处理后通过 hub MCP 的 reply 工具回复用户（不要用 hub_reply）。";

    return `${headerLines.join("\n")}\n\n${content}\n\n---\n${replyHint}`;
  }

  const from = String(msg.from ?? "unknown").trim();
  const fromId = String(msg.fromId ?? "").trim();
  return `[Forge Hub · ${channel}] 来自 ${from} (sender_id=${fromId}):\n\n${content}\n\n---\n处理后请使用 hub MCP 的 hub_reply(channel="${channel}", to="${fromId}", text="...") 回复。`;
}

// ── File Logger ─────────────────────────────────────────────────────────────

export function createSidecarLogger(hubDir: string): LogFn {
  const logFile = path.join(hubDir, "agy-sidecar.log");

  function rotateIfNeeded(): void {
    try {
      const stat = fs.statSync(logFile);
      if (stat.size < LOG_MAX_SIZE) return;
      for (let i = LOG_KEEP; i >= 1; i--) {
        const from = i === 1 ? logFile : `${logFile}.${i - 1}`;
        const to = `${logFile}.${i}`;
        try {
          fs.renameSync(from, to);
        } catch {
          // best-effort
        }
      }
    } catch {
      // file may not exist yet
    }
  }

  return (level, msg) => {
    const line = `[${new Date().toISOString()}] [agy-sidecar] ${level} ${msg}\n`;
    process.stderr.write(line);
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      rotateIfNeeded();
      fs.appendFileSync(logFile, line, "utf-8");
    } catch {
      // stderr already written
    }
  };
}

// ── Antigravity LS & agentapi Clients ───────────────────────────────────────

export function createConversationLister(
  lsAddress: string,
  csrfToken: string,
  pageSize = 30,
): ListConversationsFn {
  return async () => {
    const res = await fetch(`http://${lsAddress}/product.v1.ConversationService/ListConversations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrfToken,
      },
      body: JSON.stringify({ pageSize, includeArchived: false }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`ListConversations HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
    const data = (await res.json()) as { conversations?: AgyConversation[] };
    return Array.isArray(data.conversations) ? data.conversations : [];
  };
}

export function createAgentApiSender(agentapiExe: string): SendMessageFn {
  return async (conversationId, content) => {
    const proc = Bun.spawn([agentapiExe, "send-message", "--as-user", conversationId, content], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout: stdout.trim(), stderr: stderr.trim() };
  };
}

// ── Per-Conversation Hub WS Bridge ──────────────────────────────────────────

class ConversationBridge {
  private ws: WebSocket | null = null;
  private stopped = false;
  private retryDelayMs = WS_RETRY_START_MS;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private sendChain: Promise<void> = Promise.resolve();
  private current: SelectedConversation;

  constructor(
    initial: SelectedConversation,
    private readonly config: SidecarConfig,
    private readonly sendMessage: SendMessageFn,
    private readonly log: LogFn,
  ) {
    this.current = initial;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  update(next: SelectedConversation): void {
    const nameChanged = this.current.displayName !== next.displayName;
    this.current = next;
    if (nameChanged && this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendReady();
      this.log("INFO", `更新实例名称 ${this.current.instanceId} → ${this.current.displayName}`);
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close(1000, "conversation unselected");
      } catch {
        // ignore close errors
      }
      this.ws = null;
    }
  }

  private buildWsUrl(): string {
    const wsBase = this.config.hubUrl.replace(/^http/, "ws");
    const tokenPart = this.config.hubToken
      ? `&token=${encodeURIComponent(this.config.hubToken)}`
      : "";
    return `${wsBase}/ws?instance=${encodeURIComponent(this.current.instanceId)}${tokenPart}`;
  }

  private sendReady(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const readyPayload = {
      type: "ready",
      isChannel: true,
      projectName: this.current.displayName,
      description: `Antigravity: ${this.current.title}`,
      channels: this.config.channels,
    };
    this.ws.send(JSON.stringify(readyPayload));
  }

  private connect(): void {
    if (this.stopped) return;
    const url = this.buildWsUrl();
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      if (this.stopped || this.ws !== ws) {
        try { ws.close(); } catch { /* ignore */ }
        return;
      }
      this.retryDelayMs = WS_RETRY_START_MS;
      this.sendReady();
      this.log("INFO", `已注册实例 ${this.current.instanceId} (${this.current.displayName})`);
    };

    ws.onmessage = (event) => {
      if (this.stopped) return;
      let parsed: InboundHubMessage;
      try {
        parsed = JSON.parse(String(event.data)) as InboundHubMessage;
      } catch (err) {
        this.log("ERROR", `消息解析失败 (${this.current.instanceId}): ${String(err)}`);
        return;
      }

      const prompt = formatInboundPrompt(parsed);
      if (!prompt) {
        if (parsed.channel === "devtailor" && parsed.raw?.kind === "cancel") {
          this.log("INFO", `收到取消信号 (${this.current.instanceId})，Antigravity 端需手动停止正在运行的轮次`);
        }
        return;
      }

      const convId = this.current.id;
      const instId = this.current.instanceId;
      this.sendChain = this.sendChain
        .then(async () => {
          if (this.stopped) return;
          const res = await this.sendMessage(convId, prompt);
          if (res.code !== 0) {
            this.log("ERROR", `投递失败 (${instId} → ${convId}, exit=${res.code}): ${res.stderr || res.stdout}`);
          } else {
            this.log("INFO", `已投递消息到 Antigravity 会话 ${convId} (${this.current.title})`);
          }
        })
        .catch((err) => {
          this.log("ERROR", `投递异常 (${instId} → ${convId}): ${String(err)}`);
        });
    };

    ws.onerror = () => {
      // onclose handles retry
    };

    ws.onclose = (event) => {
      if (this.ws === ws) this.ws = null;
      if (this.stopped) return;
      const delay = this.retryDelayMs;
      this.retryDelayMs = Math.min(this.retryDelayMs * 2, WS_RETRY_MAX_MS);
      this.log("INFO", `实例 ${this.current.instanceId} 连接关闭 (code=${event.code})，${Math.round(delay / 1000)}s 后重连`);
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.connect();
      }, delay);
    };
  }
}

// ── Sidecar Supervisor ──────────────────────────────────────────────────────

export class AgySidecarSupervisor {
  private bridges = new Map<string, ConversationBridge>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private reconciling = false;
  private stopped = false;

  constructor(
    private readonly config: SidecarConfig,
    private readonly listConversations: ListConversationsFn,
    private readonly sendMessage: SendMessageFn,
    private readonly log: LogFn,
  ) {}

  get activeInstanceIds(): string[] {
    return [...this.bridges.keys()];
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.reconcileOnce();
    if (this.stopped) return;
    this.pollTimer = setInterval(() => {
      void this.reconcileOnce();
    }, this.config.pollIntervalMs);
  }

  async reconcileOnce(): Promise<void> {
    if (this.reconciling || this.stopped) return;
    this.reconciling = true;
    try {
      const raw = await this.listConversations();
      if (this.stopped) return;
      const selected = selectConversations(raw, {
        maxConversations: this.config.maxConversations,
        requiredTag: this.config.requiredTag,
        pinnedOnly: this.config.pinnedOnly,
      });

      const desiredIds = new Set(selected.map((c) => c.instanceId));

      // Remove conversations no longer in the top set
      for (const [instanceId, bridge] of this.bridges.entries()) {
        if (!desiredIds.has(instanceId)) {
          bridge.stop();
          this.bridges.delete(instanceId);
          this.log("INFO", `移除未活跃实例 ${instanceId}`);
        }
      }

      // Add or update selected conversations
      for (const conv of selected) {
        const existing = this.bridges.get(conv.instanceId);
        if (existing) {
          existing.update(conv);
        } else {
          const bridge = new ConversationBridge(conv, this.config, this.sendMessage, this.log);
          this.bridges.set(conv.instanceId, bridge);
          bridge.start();
        }
      }
    } catch (err) {
      this.log("ERROR", `刷新 Antigravity 会话列表失败: ${String(err)}`);
    } finally {
      this.reconciling = false;
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    for (const bridge of this.bridges.values()) {
      bridge.stop();
    }
    this.bridges.clear();
  }
}

// ── Main Entrypoint ─────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const config = loadSidecarConfig();
  const log = createSidecarLogger(config.hubDir);

  if (!config.lsAddress || !config.csrfToken) {
    log(
      "ERROR",
      "缺少 ANTIGRAVITY_LS_ADDRESS 或 ANTIGRAVITY_CSRF_TOKEN 环境变量。请通过 Antigravity Sidecar 运行本脚本。",
    );
    process.exit(1);
  }

  log(
    "INFO",
    `启动 Antigravity Sidecar (hub=${config.hubUrl}, channels=${config.channels.join(",")}, max=${config.maxConversations}, poll=${config.pollIntervalMs}ms)`,
  );

  const supervisor = new AgySidecarSupervisor(
    config,
    createConversationLister(config.lsAddress, config.csrfToken),
    createAgentApiSender(config.agentapiExe),
    log,
  );

  let exiting = false;
  const shutdown = (signal: string) => {
    if (exiting) return;
    exiting = true;
    log("INFO", `收到 ${signal}，关闭所有 Hub 连接...`);
    supervisor.stop();
    process.exit(0);
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGHUP", () => shutdown("SIGHUP"));

  await supervisor.start();
}

if (import.meta.main) {
  main().catch((err) => {
    process.stderr.write(`[agy-sidecar] FATAL: ${String(err)}\n`);
    process.exit(1);
  });
}
