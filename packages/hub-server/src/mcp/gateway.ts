/**
 * Hub-Bot — Unified External MCP Gateway Manager (`contract/hub-28-unified-mcp-gateway-v1`)
 *
 * Aggregates external Streamable HTTP (JSON + SSE) and pooled Stdio MCP servers
 * behind Hub-Bot's single per-Bot MCP endpoint (`/mcp/bots/:botId`), enforcing:
 *   1. Deterministic conflict-free tool namespacing (`mcp__<slug>__<tool>`, <= 64 chars).
 *   2. Per-server fault isolation (broken upstream NEVER blocks built-in or sibling tools).
 *   3. TTL-cached tool discovery & per-server call/error/latency metrics.
 *   4. Fail-Closed `[423 HUB_LOCKED]` guard with explicit `readOnlyTools` whitelist.
 *   5. Isolated Stdio subprocess environment (strips Hub master tokens) + reliable
 *      process-tree teardown via `terminateProcessTree`.
 */

import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import { buildUniversalPath } from "../adapters/acp-adapter.js";
import { HUB_VERSION } from "../core/env.js";
import { AppError } from "../core/http.js";
import { createLogger, redactSensitiveText } from "../core/logger.js";
import {
  DETACHED_PROCESS_GROUP,
  terminateProcessTree,
} from "../core/managed-subprocess.js";
import type { BotRecord } from "../bots/types.js";
import {
  McpRegistryStore,
  createIdleRuntimeState,
  toMcpServerView,
  type McpDiscoveredTool,
  type McpServerCreateInput,
  type McpServerRecord,
  type McpServerRuntimeState,
  type McpServerUpdateInput,
  type McpServerView,
} from "./registry-store.js";
import {
  MCP_LOCKED_ERROR_TEXT,
  type BotMcpToolCallResult,
  type BotMcpToolDefinition,
} from "./types.js";

const gatewayLogger = createLogger({ module: "mcp-gateway" });

const MCP_PROTOCOL_VERSION = "2025-03-26";
const DEFAULT_TOOL_CACHE_TTL_MS = 60_000;
const MAX_STDIO_LINE_BYTES = 8 * 1024 * 1024;
const MAX_STDIO_STDERR_CHARS = 2_000;

/** Hub-internal secrets that MUST NEVER leak into external Stdio MCP subprocesses. */
const STRIPPED_STDIO_ENV_KEYS = new Set([
  "HUB_API_TOKEN",
  "FORGE_HUB_API_TOKEN",
  "HUB_DASHBOARD_PASSWORD",
  "HUB_DASHBOARD_USERNAME",
  "ANTIGRAVITY_CONVERSATION_ID",
  "ANTIGRAVITY_ROOT_CONVERSATION_ID",
  "ANTIGRAVITY_TRAJECTORY_ID",
  "ANTIGRAVITY_LS_ADDRESS",
  "ANTIGRAVITY_CSRF_TOKEN",
  "CLAUDECODE",
]);

export type McpGatewayFetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type McpGatewayEventReason = "created" | "updated" | "deleted" | "tested";

export interface McpGatewayStats {
  total: number;
  enabled: number;
  connected: number;
  totalExternalTools: number;
  totalCalls: number;
  totalErrors: number;
}

export interface McpServerTestResult {
  ok: boolean;
  latencyMs: number;
  tools: McpDiscoveredTool[];
  error?: string;
  server: McpServerView;
}

export interface McpGatewayManagerOptions {
  hubDir: string;
  now?: () => Date;
  hasWorkspace?: (workspaceId: string) => boolean;
  fetchImpl?: McpGatewayFetchLike;
  toolCacheTtlMs?: number;
  onEvent?: (ev: { serverId?: string; reason: McpGatewayEventReason }) => void;
}

interface CachedUpstreamTool {
  name: string;
  namespacedName: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

interface JsonRpcResponseEnvelope {
  jsonrpc?: string;
  id?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

export const MAX_MCP_TOOL_NAME_LENGTH = 64;

/**
 * Deterministically normalizes any MCP tool name to match `^[A-Za-z0-9_-]{1,64}$`.
 * Names longer than `maxLen` are truncated and suffixed with `_<8-char-sha256>`.
 */
export function normalizeMcpToolName(
  rawName: string,
  hashSeed?: string,
  maxLen = MAX_MCP_TOOL_NAME_LENGTH,
): string {
  const safe =
    rawName
      .trim()
      .replace(/[^A-Za-z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "") || "tool";
  const cap = Math.max(12, maxLen);
  if (safe.length <= cap) {
    return safe;
  }
  const hash = crypto
    .createHash("sha256")
    .update(hashSeed ?? rawName, "utf-8")
    .digest("hex")
    .slice(0, 8);
  const prefix = safe.slice(0, cap - (hash.length + 1)).replace(/_+$/g, "") || "tool";
  return `${prefix}_${hash}`;
}

/**
 * Generates an LLM/ACP-safe tool name `mcp__<slug>__<tool>` guaranteed to match
 * `^[A-Za-z0-9_-]{1,64}$`. If longer than 64 chars, truncates and appends an 8-char SHA-256 hash.
 */
export function buildNamespacedMcpToolName(slug: string, originalToolName: string): string {
  const safeSlug =
    slug
      .trim()
      .replace(/[^A-Za-z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "") || "srv";
  const safeTool =
    originalToolName
      .trim()
      .replace(/[^A-Za-z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "") || "tool";
  return normalizeMcpToolName(
    `mcp__${safeSlug}__${safeTool}`,
    `${safeSlug}:${originalToolName}`,
    MAX_MCP_TOOL_NAME_LENGTH,
  );
}

function buildIsolatedStdioEnv(customEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || STRIPPED_STDIO_ENV_KEYS.has(k)) continue;
    env[k] = v;
  }
  env.PATH = buildUniversalPath(env.PATH);
  if (customEnv) {
    for (const [k, v] of Object.entries(customEnv)) {
      env[k] = v;
    }
  }
  return env;
}

function parseSseJsonRpcResponse(sseText: string, expectedId: unknown): JsonRpcResponseEnvelope | null {
  const normalized = sseText.replace(/\r\n/g, "\n");
  const blocks = normalized.split("\n\n");
  let fallbackMatch: JsonRpcResponseEnvelope | null = null;

  for (const block of blocks) {
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const rawData = dataLines.join("\n").trim();
    if (!rawData || rawData === "[DONE]") continue;
    try {
      const parsed = JSON.parse(rawData) as JsonRpcResponseEnvelope;
      if (parsed && typeof parsed === "object") {
        if (parsed.id === expectedId) {
          return parsed;
        }
        if (parsed.result !== undefined || parsed.error !== undefined) {
          fallbackMatch = parsed;
        }
      }
    } catch {
      // ignore non-JSON SSE comments / keepalives
    }
  }
  return fallbackMatch;
}

function normalizeToolResult(raw: unknown): BotMcpToolCallResult {
  if (raw && typeof raw === "object") {
    const obj = raw as {
      isError?: unknown;
      content?: unknown;
    };
    const isError = obj.isError === true;
    if (Array.isArray(obj.content)) {
      const items = obj.content
        .map((c) => {
          if (c && typeof c === "object" && typeof (c as { text?: unknown }).text === "string") {
            return { type: "text" as const, text: (c as { text: string }).text };
          }
          return { type: "text" as const, text: JSON.stringify(c) };
        })
        .filter((c) => c.text !== undefined);
      if (items.length > 0) {
        return {
          ...(isError ? { isError: true } : {}),
          content: items,
        };
      }
    }
    return {
      ...(isError ? { isError: true } : {}),
      content: [{ type: "text", text: JSON.stringify(raw) }],
    };
  }
  return {
    content: [{ type: "text", text: String(raw ?? "") }],
  };
}

// ── Pooled Single-Instance Stdio MCP Client ─────────────────────────────────

interface PendingStdioRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

class PooledStdioMcpClient {
  private child: ChildProcess | null = null;
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private nextId = 1;
  private stdoutBuf = "";
  private stderrTail = "";
  private readonly pending = new Map<number, PendingStdioRequest>();
  private closed = false;

  constructor(private readonly server: McpServerRecord) {}

  get pid(): number | undefined {
    return this.child && this.child.exitCode === null ? this.child.pid : undefined;
  }

  isAlive(): boolean {
    return Boolean(this.child && this.child.exitCode === null && !this.closed);
  }

  private rejectAllPending(reason: string): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    this.pending.clear();
  }

  private spawnChild(): void {
    const command = this.server.command?.trim();
    if (!command) {
      throw new Error("Stdio MCP Server 缺少 command");
    }
    const args = this.server.args ?? [];
    const child = spawn(command, args, {
      cwd: this.server.cwd || undefined,
      env: buildIsolatedStdioEnv(this.server.env),
      stdio: ["pipe", "pipe", "pipe"],
      detached: DETACHED_PROCESS_GROUP,
    });
    this.child = child;
    this.stdoutBuf = "";
    this.stderrTail = "";
    this.initialized = false;

    child.stdout?.setEncoding("utf-8");
    child.stdout?.on("data", (chunk: string) => {
      if (Buffer.byteLength(this.stdoutBuf, "utf-8") + Buffer.byteLength(chunk, "utf-8") > MAX_STDIO_LINE_BYTES) {
        this.stdoutBuf = "";
        return;
      }
      this.stdoutBuf += chunk;
      let nlIdx = this.stdoutBuf.indexOf("\n");
      while (nlIdx !== -1) {
        const line = this.stdoutBuf.slice(0, nlIdx).trim();
        this.stdoutBuf = this.stdoutBuf.slice(nlIdx + 1);
        if (line) {
          this.handleStdoutLine(line);
        }
        nlIdx = this.stdoutBuf.indexOf("\n");
      }
    });

    child.stderr?.setEncoding("utf-8");
    child.stderr?.on("data", (chunk: string) => {
      this.stderrTail = `${this.stderrTail}${chunk}`.slice(-MAX_STDIO_STDERR_CHARS);
    });

    child.stdin?.on("error", () => {
      // ignore EPIPE on shutdown
    });

    child.on("error", (err) => {
      this.rejectAllPending(`Stdio MCP 进程启动失败: ${err.message}`);
      this.child = null;
      this.initialized = false;
      this.initPromise = null;
    });

    child.on("close", (code, signal) => {
      const stderrHint = this.stderrTail.trim();
      const detail = stderrHint
        ? `Stdio MCP 进程退出 (code=${code ?? "null"}, signal=${signal ?? "none"}): ${redactSensitiveText(stderrHint, 200)}`
        : `Stdio MCP 进程退出 (code=${code ?? "null"}, signal=${signal ?? "none"})`;
      this.rejectAllPending(detail);
      if (this.child === child) {
        this.child = null;
        this.initialized = false;
        this.initPromise = null;
      }
    });
  }

  private handleStdoutLine(line: string): void {
    let parsed: JsonRpcResponseEnvelope;
    try {
      parsed = JSON.parse(line) as JsonRpcResponseEnvelope;
    } catch {
      return;
    }
    if (typeof parsed.id !== "number") return;
    const req = this.pending.get(parsed.id);
    if (!req) return;
    this.pending.delete(parsed.id);
    clearTimeout(req.timer);

    if (parsed.error) {
      req.reject(
        new Error(parsed.error.message || `MCP JSON-RPC error (${parsed.error.code ?? -32000})`),
      );
      return;
    }
    req.resolve(parsed.result);
  }

  private sendRaw(payload: unknown): void {
    if (!this.child || !this.child.stdin || this.child.exitCode !== null) {
      throw new Error("Stdio MCP 子进程未运行");
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private requestRaw(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Stdio MCP 请求 ${method} 超时 (${timeoutMs}ms)`));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, { resolve, reject, timer });
      try {
        this.sendRaw({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async ensureInitialized(timeoutMs: number): Promise<void> {
    if (this.closed) {
      throw new Error("Stdio MCP 客户端已关闭");
    }
    if (this.initialized && this.isAlive()) {
      return;
    }
    if (this.initPromise) {
      return await this.initPromise;
    }

    const p = (async () => {
      if (!this.isAlive()) {
        this.spawnChild();
      }
      await this.requestRaw(
        "initialize",
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "hub-bot-gateway", version: HUB_VERSION },
        },
        timeoutMs,
      );
      try {
        this.sendRaw({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
      } catch {
        // best-effort notification
      }
      this.initialized = true;
    })();

    this.initPromise = p;
    try {
      await p;
    } catch (err) {
      this.initPromise = null;
      await this.close();
      throw err;
    }
  }

  async request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    await this.ensureInitialized(timeoutMs);
    return await this.requestRaw(method, params, timeoutMs);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.initialized = false;
    this.initPromise = null;
    this.rejectAllPending("Stdio MCP 客户端已关闭");
    const proc = this.child;
    this.child = null;
    if (proc) {
      try {
        proc.stdin?.end();
      } catch {
        // ignore
      }
      await terminateProcessTree(proc, {
        graceMs: 1_500,
        killGraceMs: 1_000,
        label: `mcp-stdio:${this.server.slug}`,
      });
    }
  }
}

// ── Per-Server Runtime Tracker ──────────────────────────────────────────────

interface GatewayServerRuntime {
  status: McpServerRuntimeState["status"];
  tools: CachedUpstreamTool[];
  toolsFetchedAt?: number;
  lastCheckedAt?: string;
  lastError?: string;
  lastLatencyMs?: number;
  totalCalls: number;
  totalErrors: number;
  lastCalledAt?: string;
  httpSessionId?: string;
  httpInitialized: boolean;
  stdioClient?: PooledStdioMcpClient;
}

export class McpGatewayManager {
  readonly registry: McpRegistryStore;
  private readonly nowFn: () => Date;
  private readonly fetchImpl: McpGatewayFetchLike;
  private readonly toolCacheTtlMs: number;
  private readonly onEvent?: (ev: { serverId?: string; reason: McpGatewayEventReason }) => void;
  private readonly runtimes = new Map<string, GatewayServerRuntime>();
  private readonly reverseToolRoutes = new Map<string, { serverId: string; originalName: string }>();
  private httpReqSeq = 1;

  constructor(opts: McpGatewayManagerOptions) {
    this.nowFn = opts.now ?? (() => new Date());
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
    this.toolCacheTtlMs = Math.max(1_000, opts.toolCacheTtlMs ?? DEFAULT_TOOL_CACHE_TTL_MS);
    this.onEvent = opts.onEvent;
    this.registry = new McpRegistryStore({
      hubDir: opts.hubDir,
      now: this.nowFn,
      hasWorkspace: opts.hasWorkspace,
    });
  }

  private emitEvent(reason: McpGatewayEventReason, serverId?: string): void {
    try {
      this.onEvent?.({ ...(serverId ? { serverId } : {}), reason });
    } catch (err) {
      gatewayLogger.warn("派发 mcp_servers_updated 事件异常", { serverId, reason, err });
    }
  }

  private getOrCreateRuntime(server: McpServerRecord): GatewayServerRuntime {
    let rt = this.runtimes.get(server.id);
    if (!rt) {
      rt = {
        status: server.enabled ? "idle" : "disabled",
        tools: [],
        totalCalls: 0,
        totalErrors: 0,
        httpInitialized: false,
      };
      this.runtimes.set(server.id, rt);
    }
    return rt;
  }

  private buildRuntimeView(server: McpServerRecord): McpServerRuntimeState {
    const rt = this.runtimes.get(server.id);
    if (!rt) {
      return createIdleRuntimeState(server.enabled);
    }
    const status: McpServerRuntimeState["status"] = !server.enabled ? "disabled" : rt.status;
    const pid = server.transport === "stdio" ? rt.stdioClient?.pid : undefined;
    return {
      status,
      toolCount: rt.tools.length,
      tools: rt.tools.map((t) => ({
        name: t.name,
        namespacedName: t.namespacedName,
        description: t.description,
      })),
      ...(rt.lastCheckedAt ? { lastCheckedAt: rt.lastCheckedAt } : {}),
      ...(rt.lastError ? { lastError: rt.lastError } : {}),
      ...(rt.lastLatencyMs !== undefined ? { lastLatencyMs: rt.lastLatencyMs } : {}),
      totalCalls: rt.totalCalls,
      totalErrors: rt.totalErrors,
      ...(rt.lastCalledAt ? { lastCalledAt: rt.lastCalledAt } : {}),
      ...(pid !== undefined ? { pid } : {}),
    };
  }

  private clearServerReverseRoutes(serverId: string): void {
    for (const [toolName, route] of this.reverseToolRoutes.entries()) {
      if (route.serverId === serverId) {
        this.reverseToolRoutes.delete(toolName);
      }
    }
  }

  private rebuildServerReverseRoutes(serverId: string, tools: CachedUpstreamTool[]): void {
    this.clearServerReverseRoutes(serverId);
    for (const tool of tools) {
      this.reverseToolRoutes.set(tool.namespacedName, {
        serverId,
        originalName: tool.name,
      });
    }
  }

  private async disposeServerRuntime(serverId: string, clearStats = false): Promise<void> {
    this.clearServerReverseRoutes(serverId);
    const rt = this.runtimes.get(serverId);
    if (!rt) return;
    if (rt.stdioClient) {
      const client = rt.stdioClient;
      rt.stdioClient = undefined;
      await client.close();
    }
    if (clearStats) {
      this.runtimes.delete(serverId);
    } else {
      rt.httpInitialized = false;
      rt.httpSessionId = undefined;
      rt.toolsFetchedAt = undefined;
      rt.tools = [];
      rt.status = "idle";
      rt.lastError = undefined;
    }
  }

  // ── Registry CRUD + Views ─────────────────────────────────────────────────

  listServerViews(): McpServerView[] {
    return this.registry.listServers().map((s) => toMcpServerView(s, this.buildRuntimeView(s)));
  }

  getServerView(serverId: string): McpServerView | null {
    const server = this.registry.getServer(serverId);
    if (!server) return null;
    return toMcpServerView(server, this.buildRuntimeView(server));
  }

  getStats(): McpGatewayStats {
    const servers = this.registry.listServers();
    let enabled = 0;
    let connected = 0;
    let totalExternalTools = 0;
    let totalCalls = 0;
    let totalErrors = 0;

    for (const s of servers) {
      if (s.enabled) enabled += 1;
      const rt = this.runtimes.get(s.id);
      if (rt) {
        if (s.enabled && rt.status === "connected") connected += 1;
        if (s.enabled) totalExternalTools += rt.tools.length;
        totalCalls += rt.totalCalls;
        totalErrors += rt.totalErrors;
      }
    }

    return {
      total: servers.length,
      enabled,
      connected,
      totalExternalTools,
      totalCalls,
      totalErrors,
    };
  }

  createServer(input: McpServerCreateInput): McpServerView {
    const record = this.registry.createServer(input);
    this.emitEvent("created", record.id);
    return toMcpServerView(record, this.buildRuntimeView(record));
  }

  async updateServer(serverId: string, patch: McpServerUpdateInput): Promise<McpServerView> {
    const updated = this.registry.updateServer(serverId, patch);
    await this.disposeServerRuntime(updated.id, false);
    const rt = this.getOrCreateRuntime(updated);
    rt.status = updated.enabled ? "idle" : "disabled";
    this.emitEvent("updated", updated.id);
    return toMcpServerView(updated, this.buildRuntimeView(updated));
  }

  async deleteServer(serverId: string): Promise<{ deleted: true; id: string }> {
    const existing = this.registry.getServer(serverId);
    if (!existing) {
      throw AppError.notFound("MCP_SERVER_NOT_FOUND", `外部 MCP Server 不存在: ${serverId}`);
    }
    await this.disposeServerRuntime(existing.id, true);
    this.registry.deleteServer(existing.id);
    this.emitEvent("deleted", existing.id);
    return { deleted: true, id: existing.id };
  }

  // ── Upstream Transport Execution (Streamable HTTP JSON/SSE & Pooled Stdio) ─

  private async sendHttpRpc(
    server: McpServerRecord,
    rt: GatewayServerRuntime,
    method: string,
    params: Record<string, unknown>,
    isNotification = false,
  ): Promise<unknown> {
    const url = server.url;
    if (!url) {
      throw new Error("HTTP MCP Server 缺少 url");
    }

    const reqId = isNotification ? undefined : this.httpReqSeq++;
    const payload = isNotification
      ? { jsonrpc: "2.0", method, params }
      : { jsonrpc: "2.0", id: reqId, method, params };

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(server.headers ?? {}),
    };
    if (rt.httpSessionId) {
      headers["Mcp-Session-Id"] = rt.httpSessionId;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), server.timeoutMs);
    timer.unref?.();

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw new Error(`HTTP MCP 请求 ${method} 超时 (${server.timeoutMs}ms)`);
      }
      throw new Error(`HTTP MCP 网络请求失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      clearTimeout(timer);
    }

    const sessionHeader =
      res.headers.get("Mcp-Session-Id") ?? res.headers.get("mcp-session-id") ?? undefined;
    if (sessionHeader && sessionHeader.trim()) {
      rt.httpSessionId = sessionHeader.trim();
    }

    if (isNotification) {
      return undefined;
    }

    if (res.status === 202 || res.status === 204) {
      return undefined;
    }

    const contentType = (res.headers.get("Content-Type") ?? "").toLowerCase();
    const rawBody = await res.text();

    if (!res.ok) {
      // Reset session on 404/410 so next attempt re-initializes cleanly
      if (res.status === 404 || res.status === 410) {
        rt.httpInitialized = false;
        rt.httpSessionId = undefined;
      }
      throw new Error(
        `HTTP MCP 上游返回 ${res.status}: ${redactSensitiveText(rawBody.trim() || res.statusText, 200)}`,
      );
    }

    let envelope: JsonRpcResponseEnvelope | null = null;
    if (contentType.includes("text/event-stream")) {
      envelope = parseSseJsonRpcResponse(rawBody, reqId);
      if (!envelope) {
        throw new Error("HTTP MCP SSE 响应未包含有效的 JSON-RPC 结果帧");
      }
    } else {
      try {
        envelope = JSON.parse(rawBody) as JsonRpcResponseEnvelope;
      } catch {
        throw new Error(`HTTP MCP 返回非 JSON 响应: ${redactSensitiveText(rawBody.trim(), 160)}`);
      }
    }

    if (envelope.error) {
      throw new Error(
        envelope.error.message || `MCP 上游错误 (code=${envelope.error.code ?? -32000})`,
      );
    }
    return envelope.result;
  }

  private async ensureHttpInitialized(
    server: McpServerRecord,
    rt: GatewayServerRuntime,
    forceReinit = false,
  ): Promise<void> {
    if (rt.httpInitialized && !forceReinit) return;
    rt.httpSessionId = undefined;
    await this.sendHttpRpc(server, rt, "initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "hub-bot-gateway", version: HUB_VERSION },
    });
    // Best-effort initialized notification
    await this.sendHttpRpc(server, rt, "notifications/initialized", {}, true).catch(() => {});
    rt.httpInitialized = true;
  }

  private async requestUpstream(
    server: McpServerRecord,
    method: string,
    params: Record<string, unknown>,
    opts?: { forceReinit?: boolean },
  ): Promise<unknown> {
    const rt = this.getOrCreateRuntime(server);
    if (server.transport === "http") {
      await this.ensureHttpInitialized(server, rt, opts?.forceReinit === true);
      try {
        return await this.sendHttpRpc(server, rt, method, params);
      } catch (err) {
        // Retry once with fresh initialize if upstream session was expired
        if (!rt.httpInitialized && !opts?.forceReinit) {
          await this.ensureHttpInitialized(server, rt, true);
          return await this.sendHttpRpc(server, rt, method, params);
        }
        throw err;
      }
    }

    // Pooled Stdio transport
    if (!rt.stdioClient || !rt.stdioClient.isAlive() || opts?.forceReinit) {
      if (rt.stdioClient) {
        await rt.stdioClient.close();
      }
      rt.stdioClient = new PooledStdioMcpClient(server);
    }
    return await rt.stdioClient.request(method, params, server.timeoutMs);
  }

  // ── Tool Discovery & Probe ────────────────────────────────────────────────

  async refreshServerTools(
    server: McpServerRecord,
    opts?: { forceReinit?: boolean },
  ): Promise<CachedUpstreamTool[]> {
    const rt = this.getOrCreateRuntime(server);
    if (!server.enabled) {
      rt.status = "disabled";
      return [];
    }

    const startedMs = performance.now();
    try {
      const result = (await this.requestUpstream(server, "tools/list", {}, opts)) as
        | { tools?: Array<{ name?: unknown; description?: unknown; inputSchema?: unknown }> }
        | undefined;
      const rawTools = Array.isArray(result?.tools) ? result!.tools : [];
      const seenNames = new Set<string>();
      const discovered: CachedUpstreamTool[] = [];

      for (const item of rawTools) {
        const origName = typeof item?.name === "string" ? item.name.trim() : "";
        if (!origName) continue;
        let namespacedName = buildNamespacedMcpToolName(server.slug, origName);
        if (seenNames.has(namespacedName)) {
          const dedupHash = crypto
            .createHash("sha256")
            .update(`${server.slug}:${origName}:${discovered.length}`, "utf-8")
            .digest("hex")
            .slice(0, 8);
          const prefix = namespacedName.slice(0, MAX_MCP_TOOL_NAME_LENGTH - 9).replace(/_+$/g, "") || "mcp";
          namespacedName = `${prefix}_${dedupHash}`;
        }
        seenNames.add(namespacedName);
        const description = typeof item.description === "string" ? item.description.trim() : "";
        const inputSchema =
          item.inputSchema && typeof item.inputSchema === "object" && !Array.isArray(item.inputSchema)
            ? (item.inputSchema as Record<string, unknown>)
            : { type: "object", properties: {} };
        discovered.push({
          name: origName,
          namespacedName,
          description,
          inputSchema,
        });
      }

      const latencyMs = Math.max(0, Math.round(performance.now() - startedMs));
      const nowIso = this.nowFn().toISOString();
      rt.tools = discovered;
      rt.toolsFetchedAt = this.nowFn().getTime();
      rt.status = "connected";
      rt.lastCheckedAt = nowIso;
      rt.lastLatencyMs = latencyMs;
      rt.lastError = undefined;
      this.rebuildServerReverseRoutes(server.id, discovered);
      return discovered;
    } catch (err) {
      const latencyMs = Math.max(0, Math.round(performance.now() - startedMs));
      const msg = redactSensitiveText(err instanceof Error ? err.message : String(err), 300);
      rt.status = "error";
      rt.lastCheckedAt = this.nowFn().toISOString();
      rt.lastLatencyMs = latencyMs;
      rt.lastError = msg;
      gatewayLogger.warn("拉取外部 MCP Server 工具列表失败", {
        serverId: server.id,
        slug: server.slug,
        error: msg,
      });
      throw new Error(msg);
    }
  }

  private async getCachedOrFetchTools(
    server: McpServerRecord,
    forceRefresh = false,
  ): Promise<CachedUpstreamTool[]> {
    if (!server.enabled) return [];
    const rt = this.getOrCreateRuntime(server);
    const nowMs = this.nowFn().getTime();
    if (
      !forceRefresh &&
      rt.toolsFetchedAt !== undefined &&
      nowMs - rt.toolsFetchedAt < this.toolCacheTtlMs &&
      rt.status === "connected"
    ) {
      return rt.tools;
    }
    return await this.refreshServerTools(server);
  }

  async testServer(serverId: string): Promise<McpServerTestResult> {
    const server = this.registry.getServer(serverId);
    if (!server) {
      throw AppError.notFound("MCP_SERVER_NOT_FOUND", `外部 MCP Server 不存在: ${serverId}`);
    }
    const startedMs = performance.now();
    try {
      // Allow testing even if currently disabled? Contract says probe live initialize+tools/list;
      // if disabled, run probe with temporary enabled copy so user can verify before enabling.
      const probeTarget: McpServerRecord = server.enabled ? server : { ...server, enabled: true };
      const tools = await this.refreshServerTools(probeTarget, { forceReinit: true });
      const latencyMs = Math.max(0, Math.round(performance.now() - startedMs));
      const rt = this.getOrCreateRuntime(server);
      if (!server.enabled) {
        rt.status = "disabled";
        if (rt.stdioClient) {
          const client = rt.stdioClient;
          rt.stdioClient = undefined;
          await client.close().catch(() => {});
        }
      }
      this.emitEvent("tested", server.id);
      return {
        ok: true,
        latencyMs,
        tools: tools.map((t) => ({
          name: t.name,
          namespacedName: t.namespacedName,
          description: t.description,
        })),
        server: toMcpServerView(server, this.buildRuntimeView(server)),
      };
    } catch (err) {
      const latencyMs = Math.max(0, Math.round(performance.now() - startedMs));
      const errorMsg = err instanceof Error ? err.message : String(err);
      this.emitEvent("tested", server.id);
      return {
        ok: false,
        latencyMs,
        tools: [],
        error: errorMsg,
        server: toMcpServerView(server, this.buildRuntimeView(server)),
      };
    }
  }

  async getServerToolsView(
    serverId: string,
    refresh = false,
  ): Promise<{
    serverId: string;
    tools: McpDiscoveredTool[];
    lastCheckedAt?: string;
    lastError?: string;
  }> {
    const server = this.registry.getServer(serverId);
    if (!server) {
      throw AppError.notFound("MCP_SERVER_NOT_FOUND", `外部 MCP Server 不存在: ${serverId}`);
    }
    if (server.enabled) {
      await this.getCachedOrFetchTools(server, refresh).catch(() => {});
    }
    const view = this.buildRuntimeView(server);
    return {
      serverId: server.id,
      tools: view.tools,
      ...(view.lastCheckedAt ? { lastCheckedAt: view.lastCheckedAt } : {}),
      ...(view.lastError ? { lastError: view.lastError } : {}),
    };
  }

  // ── Per-Bot Authorization, Aggregation & Tool Execution ───────────────────

  resolveAuthorizedServersForBot(bot: BotRecord): McpServerRecord[] {
    const boundIds = new Set(bot.mcpServerIds ?? []);
    return this.registry.listServers().filter((server) => {
      if (!server.enabled) return false;
      if (server.scope === "workspace" && server.workspaceId !== bot.workspaceId) {
        return false;
      }
      return server.mountMode === "all" || boundIds.has(server.id);
    });
  }

  buildMcpInstructionsForBot(bot: BotRecord): string | undefined {
    const authorized = this.resolveAuthorizedServersForBot(bot);
    if (authorized.length === 0) return undefined;
    const summary = authorized
      .map((s) => {
        const count = this.runtimes.get(s.id)?.tools.length ?? 0;
        return `${s.name}(前缀 mcp__${s.slug}__${count > 0 ? ` · ${count} 工具` : ""})`;
      })
      .join("、");
    return `当前已为你挂载外部 MCP 服务：${summary}。调用时请使用对应的 mcp__<slug>__<tool> 工具名。`;
  }

  async listExternalToolsForBot(bot: BotRecord): Promise<BotMcpToolDefinition[]> {
    const authorized = this.resolveAuthorizedServersForBot(bot);
    if (authorized.length === 0) return [];

    // Single-server fault isolation: one broken upstream NEVER blocks others
    const settled = await Promise.allSettled(
      authorized.map(async (server) => ({
        server,
        tools: await this.getCachedOrFetchTools(server, false),
      })),
    );

    const out: BotMcpToolDefinition[] = [];
    const seen = new Set<string>();
    for (const res of settled) {
      if (res.status !== "fulfilled") continue;
      const { server, tools } = res.value;
      for (const tool of tools) {
        let exposedName = tool.namespacedName;
        if (seen.has(exposedName)) {
          const disambigHash = crypto
            .createHash("sha256")
            .update(`${server.id}:${server.slug}:${tool.name}`, "utf-8")
            .digest("hex")
            .slice(0, 8);
          const prefix =
            exposedName.slice(0, MAX_MCP_TOOL_NAME_LENGTH - 9).replace(/_+$/g, "") || "mcp";
          exposedName = `${prefix}_${disambigHash}`;
          if (seen.has(exposedName)) continue;
        }
        seen.add(exposedName);
        this.reverseToolRoutes.set(exposedName, {
          serverId: server.id,
          originalName: tool.name,
        });
        out.push({
          name: exposedName,
          description: `[${server.name}] ${tool.description || tool.name}`,
          inputSchema: tool.inputSchema,
        });
      }
    }
    return out;
  }

  async getBotExternalToolsSummary(bot: BotRecord): Promise<
    Array<{
      id: string;
      name: string;
      slug: string;
      status: McpServerRuntimeState["status"];
      toolCount: number;
      tools: McpDiscoveredTool[];
    }>
  > {
    const authorized = this.resolveAuthorizedServersForBot(bot);
    await Promise.allSettled(authorized.map((s) => this.getCachedOrFetchTools(s, false)));
    return authorized.map((server) => {
      const rt = this.buildRuntimeView(server);
      return {
        id: server.id,
        name: server.name,
        slug: server.slug,
        status: rt.status,
        toolCount: rt.toolCount,
        tools: rt.tools,
      };
    });
  }

  async callExternalToolForBot(
    bot: BotRecord,
    namespacedToolName: string,
    args: Record<string, unknown>,
    opts: { isHubLocked: () => boolean },
  ): Promise<BotMcpToolCallResult | null> {
    if (!namespacedToolName.startsWith("mcp__")) {
      return null;
    }

    const authorized = this.resolveAuthorizedServersForBot(bot);
    const authorizedById = new Map(authorized.map((s) => [s.id, s]));
    let matchedServer: McpServerRecord | null = null;
    let matchedTool: CachedUpstreamTool | null = null;

    // 1. Direct O(1) reverse route lookup (supports truncated slugs & cross-server disambiguation)
    const directRoute = this.reverseToolRoutes.get(namespacedToolName);
    if (directRoute) {
      const candidateServer = authorizedById.get(directRoute.serverId);
      if (candidateServer) {
        const rt = this.runtimes.get(candidateServer.id);
        const hit =
          rt?.tools.find((t) => t.name === directRoute.originalName) ??
          rt?.tools.find((t) => t.namespacedName === namespacedToolName);
        if (hit) {
          matchedServer = candidateServer;
          matchedTool = hit;
        }
      }
    }

    // 2. Scan already-cached tools across all authorized servers (no fragile slug prefix assumption)
    if (!matchedServer) {
      for (const server of authorized) {
        const rt = this.runtimes.get(server.id);
        const hit = rt?.tools.find((t) => t.namespacedName === namespacedToolName);
        if (hit) {
          matchedServer = server;
          matchedTool = hit;
          break;
        }
      }
    }

    // 3. If not found in cache, refresh matching authorized servers lazily (including long-slug candidates)
    if (!matchedServer) {
      for (const server of authorized) {
        const fullPrefix = `mcp__${server.slug}__`;
        const truncSafePrefix = fullPrefix.slice(0, Math.min(fullPrefix.length, MAX_MCP_TOOL_NAME_LENGTH - 9));
        if (!namespacedToolName.startsWith(truncSafePrefix)) continue;
        try {
          const tools = await this.getCachedOrFetchTools(server, false);
          const hit = tools.find((t) => t.namespacedName === namespacedToolName);
          if (hit) {
            matchedServer = server;
            matchedTool = hit;
            break;
          }
        } catch {
          // isolate broken server
        }
      }
    }

    if (!matchedServer || !matchedTool) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `外部 MCP 工具未授权或不存在: ${namespacedToolName}`,
          },
        ],
      };
    }

    // 3. Fail-Closed 423 HUB_LOCKED guard (only explicitly whitelisted readOnlyTools pass)
    if (opts.isHubLocked()) {
      const allowSet = new Set(matchedServer.readOnlyTools ?? []);
      const isWhitelisted =
        allowSet.has(matchedTool.name) || allowSet.has(matchedTool.namespacedName);
      if (!isWhitelisted) {
        return {
          isError: true,
          content: [{ type: "text", text: MCP_LOCKED_ERROR_TEXT }],
        };
      }
    }

    // 4. Forward `tools/call` to upstream and record metrics
    const rt = this.getOrCreateRuntime(matchedServer);
    const startedMs = performance.now();
    rt.totalCalls += 1;
    rt.lastCalledAt = this.nowFn().toISOString();

    try {
      const rawResult = await this.requestUpstream(matchedServer, "tools/call", {
        name: matchedTool.name,
        arguments: args ?? {},
      });
      rt.lastLatencyMs = Math.max(0, Math.round(performance.now() - startedMs));
      rt.status = "connected";
      rt.lastError = undefined;
      return normalizeToolResult(rawResult);
    } catch (err) {
      rt.totalErrors += 1;
      rt.lastLatencyMs = Math.max(0, Math.round(performance.now() - startedMs));
      const msg = redactSensitiveText(err instanceof Error ? err.message : String(err), 300);
      rt.lastError = msg;
      gatewayLogger.warn("调用外部 MCP 工具失败", {
        botId: bot.id,
        serverId: matchedServer.id,
        tool: matchedTool.name,
        error: msg,
      });
      return {
        isError: true,
        content: [{ type: "text", text: `外部 MCP 工具调用失败 (${matchedServer.name}): ${msg}` }],
      };
    }
  }

  async shutdown(): Promise<void> {
    const ids = [...this.runtimes.keys()];
    await Promise.allSettled(ids.map((id) => this.disposeServerRuntime(id, true)));
  }
}
