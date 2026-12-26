/**
 * Hub-Bot — Edge Node Federation Registry & Bidirectional WS Gateway (`/ws/node`)
 *
 * Manages:
 *   - Paired edge node records (via `EdgeNodeStore`, SHA-256 + timingSafeEqual)
 *   - Live outbound edge node WebSocket sessions (with duplicate-socket replacement)
 *   - Request-correlated RPC proxy (12 methods, 25s default / 35s start & restart timeouts)
 *   - Reference-counted remote Bot stream subscriptions (`sub_bot` 0→1, `unsub_bot` 1→0)
 *   - Real-time `edge_node_updated` global event fanout
 */

import crypto from "node:crypto";
import { HUB_VERSION } from "../core/config.js";
import { AppError, type ApiErrorCode } from "../core/http.js";
import { createLogger } from "../core/logger.js";
import { EdgeNodeStore } from "./store.js";
import type {
  DetectedFramework,
  EdgeNodeAdoptedBinding,
  EdgeNodeEventReason,
  EdgeNodeMcpTunnelRequest,
  EdgeNodeMcpTunnelResponse,
  EdgeNodePairingRecord,
  EdgeNodeRpcMethod,
  EdgeNodeSocketLike,
  EdgeNodeView,
  GitEngineInfo,
  NodeBotStreamEvent,
  NodeBotView,
} from "./types.js";

const nodesLogger = createLogger({ module: "nodes" });

const DEFAULT_RPC_TIMEOUT_MS = 25_000;
const START_RPC_TIMEOUT_MS = 35_000;
const GIT_RPC_TIMEOUT_MS = 60_000;
const MAX_MCP_TUNNEL_FRAME_BYTES = 4 * 1024 * 1024;

interface PendingRpcEntry {
  reqId: string;
  method: EdgeNodeRpcMethod;
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface LiveEdgeNodeSession {
  pairingId: string;
  ws: EdgeNodeSocketLike;
  connectedAt: string;
  lastSeenAt: string;
  nodeId?: string;
  name?: string;
  hostname?: string;
  os?: string;
  arch?: string;
  version?: string;
  bots: NodeBotView[];
  detectedFrameworks: DetectedFramework[];
  gitEngine?: GitEngineInfo;
  pendingRpcs: Map<string, PendingRpcEntry>;
}

export interface EdgeNodeRegistryOptions {
  hubDir: string;
  now?: () => Date;
  hubVersion?: string;
  defaultRpcTimeoutMs?: number;
  startRpcTimeoutMs?: number;
  gitRpcTimeoutMs?: number;
  getAdoptedBindings?: (pairingId: string) => EdgeNodeAdoptedBinding[];
  handleMcpTunnelRequest?: (req: EdgeNodeMcpTunnelRequest) => Promise<EdgeNodeMcpTunnelResponse>;
  onEvent?: (ev: { nodeId: string; reason: EdgeNodeEventReason }) => void;
}

function normalizeGitEngineInfo(raw: unknown): GitEngineInfo | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const mode = obj.mode === "system" || obj.mode === "builtin" ? obj.mode : null;
  if (!mode) return undefined;
  const systemAvailable =
    typeof obj.systemAvailable === "boolean" ? obj.systemAvailable : mode === "system";
  const version =
    typeof obj.version === "string" && obj.version.trim() ? obj.version.trim() : undefined;
  return {
    mode,
    systemAvailable,
    ...(version ? { version } : {}),
  };
}

function getNodeBotId(view: unknown): string {
  if (!view || typeof view !== "object") return "";
  const obj = view as { bot?: { id?: unknown }; id?: unknown };
  if (obj.bot && typeof obj.bot.id === "string" && obj.bot.id.trim()) {
    return obj.bot.id.trim();
  }
  if (typeof obj.id === "string" && obj.id.trim()) {
    return obj.id.trim();
  }
  return "";
}

function getNodeBotStatusAndTurns(view: unknown): { status: string; activeTurns: number } {
  if (!view || typeof view !== "object") {
    return { status: "unknown", activeTurns: 0 };
  }
  const obj = view as {
    runtime?: { status?: unknown; activeTurns?: unknown };
    status?: unknown;
    activeTurns?: unknown;
  };
  const status =
    typeof obj.runtime?.status === "string"
      ? obj.runtime.status
      : typeof obj.status === "string"
        ? obj.status
        : "unknown";
  const activeTurns =
    typeof obj.runtime?.activeTurns === "number"
      ? obj.runtime.activeTurns
      : typeof obj.activeTurns === "number"
        ? obj.activeTurns
        : 0;
  return { status, activeTurns };
}

function mapRemoteRpcError(codeRaw: unknown, messageRaw: unknown): AppError {
  const codeStr = typeof codeRaw === "string" ? codeRaw.trim().toUpperCase() : "";
  const message =
    typeof messageRaw === "string" && messageRaw.trim()
      ? messageRaw.trim()
      : "边缘节点 RPC 调用失败";

  if (codeStr === "VALIDATION_ERROR" || codeStr === "INVALID_JSON") {
    return new AppError(400, codeStr as ApiErrorCode, message);
  }
  if (codeStr === "NOT_FOUND" || codeStr === "BOT_NOT_FOUND") {
    return AppError.notFound("BOT_NOT_FOUND", message);
  }
  if (codeStr === "FORBIDDEN") {
    return AppError.forbidden(message);
  }
  if (codeStr === "UNAUTHORIZED") {
    return AppError.unauthorized(message);
  }
  if (codeStr === "CONFLICT" || codeStr === "BOT_PAUSED") {
    return AppError.conflict(codeStr as "CONFLICT" | "BOT_PAUSED", message);
  }
  if (codeStr === "HUB_LOCKED") {
    return AppError.locked(message);
  }
  if (codeStr === "BOT_START_FAILED") {
    return new AppError(502, "BOT_START_FAILED", message);
  }
  if (codeStr === "INTERNAL_ERROR") {
    return AppError.internal(message);
  }
  return new AppError(502, "ADAPTER_ERROR", message);
}

export class EdgeNodeRegistry {
  readonly store: EdgeNodeStore;
  private readonly nowFn: () => Date;
  private readonly hubVersion: string;
  private readonly defaultRpcTimeoutMs: number;
  private readonly startRpcTimeoutMs: number;
  private readonly gitRpcTimeoutMs: number;
  private readonly getAdoptedBindings?: (pairingId: string) => EdgeNodeAdoptedBinding[];
  private readonly handleMcpTunnelRequest?: (
    req: EdgeNodeMcpTunnelRequest,
  ) => Promise<EdgeNodeMcpTunnelResponse>;
  private readonly onEvent?: (ev: { nodeId: string; reason: EdgeNodeEventReason }) => void;

  /** Live edge node WS sessions keyed by `pairingId`. */
  private readonly sessions = new Map<string, LiveEdgeNodeSession>();
  /** Reference-counted browser subscribers keyed by `${pairingId}::${botId}`. */
  private readonly botSubscribers = new Map<string, Set<(ev: NodeBotStreamEvent) => void>>();

  constructor(opts: EdgeNodeRegistryOptions) {
    this.nowFn = opts.now ?? (() => new Date());
    this.hubVersion = opts.hubVersion ?? HUB_VERSION;
    this.defaultRpcTimeoutMs = Math.max(50, opts.defaultRpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS);
    this.startRpcTimeoutMs = Math.max(50, opts.startRpcTimeoutMs ?? START_RPC_TIMEOUT_MS);
    this.gitRpcTimeoutMs = Math.max(50, opts.gitRpcTimeoutMs ?? GIT_RPC_TIMEOUT_MS);
    this.getAdoptedBindings = opts.getAdoptedBindings;
    this.handleMcpTunnelRequest = opts.handleMcpTunnelRequest;
    this.onEvent = opts.onEvent;
    this.store = new EdgeNodeStore({
      hubDir: opts.hubDir,
      now: this.nowFn,
    });
  }

  private subKey(pairingId: string, botId: string): string {
    return `${pairingId}::${botId}`;
  }

  private emitNodeEvent(pairingId: string, reason: EdgeNodeEventReason): void {
    try {
      this.onEvent?.({ nodeId: pairingId, reason });
    } catch (err) {
      nodesLogger.warn("派发 edge_node_updated 事件异常", { pairingId, reason, err });
    }
  }

  private isSameSocket(a: EdgeNodeSocketLike, b: EdgeNodeSocketLike): boolean {
    return a === b || a.data === b.data;
  }

  private safeSend(ws: EdgeNodeSocketLike, payload: unknown): boolean {
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  private rejectAllPendingRpcs(session: LiveEdgeNodeSession, reasonMessage: string): void {
    for (const entry of session.pendingRpcs.values()) {
      clearTimeout(entry.timer);
      entry.reject(new AppError(503, "NODE_OFFLINE", reasonMessage));
    }
    session.pendingRpcs.clear();
  }

  private broadcastNodeOfflineToSubscribers(
    pairingId: string,
    message = "边缘设备已断开连接",
  ): void {
    const prefix = `${pairingId}::`;
    const ts = this.nowFn().toISOString();
    for (const [key, listeners] of [...this.botSubscribers.entries()]) {
      if (!key.startsWith(prefix) || listeners.size === 0) continue;
      const botId = key.slice(prefix.length);
      const offlineEv: NodeBotStreamEvent = {
        type: "error",
        botId,
        code: "NODE_OFFLINE",
        message,
        ts,
      };
      for (const listener of [...listeners]) {
        try {
          listener(offlineEv);
        } catch {
          // isolate broken subscriber
        }
      }
    }
  }

  private buildView(record: EdgeNodePairingRecord, session?: LiveEdgeNodeSession): EdgeNodeView {
    const online = Boolean(session);
    const nodeId = session?.nodeId ?? record.nodeId;
    const name = session?.name ?? record.name ?? record.label;
    const hostname = session?.hostname ?? record.hostname;
    const os = session?.os ?? record.os;
    const arch = session?.arch ?? record.arch;
    const version = session?.version ?? record.version;
    const bots = online ? session!.bots : record.botsSnapshot ?? [];
    const detectedFrameworks = online
      ? session!.detectedFrameworks
      : record.detectedFrameworks ?? [];
    const gitEngine = session?.gitEngine ?? record.gitEngine;
    const lastSeenAt = session?.lastSeenAt ?? record.lastSeenAt;
    const adoptedBindings = this.getAdoptedBindings ? this.getAdoptedBindings(record.pairingId) : undefined;

    return {
      id: record.pairingId,
      pairingId: record.pairingId,
      ...(nodeId ? { nodeId } : {}),
      label: record.label,
      name,
      online,
      ...(hostname ? { hostname } : {}),
      ...(os ? { os } : {}),
      ...(arch ? { arch } : {}),
      ...(version ? { version } : {}),
      tokenPreview: record.tokenPreview,
      bots,
      detectedFrameworks,
      ...(gitEngine ? { gitEngine } : {}),
      ...(adoptedBindings !== undefined ? { adoptedBindings } : {}),
      createdAt: record.createdAt,
      ...(session ? { connectedAt: session.connectedAt } : {}),
      ...(lastSeenAt ? { lastSeenAt } : {}),
    };
  }

  // ── Pairing & Discovery APIs ───────────────────────────────────────────────

  authenticateNodeToken(rawToken: string): EdgeNodePairingRecord | null {
    return this.store.authenticateToken(rawToken);
  }

  resolveNode(nodeKey: string): EdgeNodePairingRecord | null {
    const clean = nodeKey.trim();
    if (!clean) return null;
    const fromStore = this.store.resolveByKey(clean);
    if (fromStore) return fromStore;
    // Also check live session self-reported nodeId in case metadata write lagged
    for (const session of this.sessions.values()) {
      if (session.nodeId === clean) {
        return this.store.getByPairingId(session.pairingId);
      }
    }
    return null;
  }

  listNodes(): EdgeNodeView[] {
    return this.store
      .listPairings()
      .map((rec) => this.buildView(rec, this.sessions.get(rec.pairingId)));
  }

  getNodeView(nodeKey: string): EdgeNodeView | null {
    const rec = this.resolveNode(nodeKey);
    if (!rec) return null;
    return this.buildView(rec, this.sessions.get(rec.pairingId));
  }

  getOnlineNodeCount(): number {
    return this.sessions.size;
  }

  pairNode(label?: string): { node: EdgeNodeView; nodeToken: string; wsPath: "/ws/node" } {
    const { record, nodeToken } = this.store.createPairing(label);
    const node = this.buildView(record, undefined);
    this.emitNodeEvent(record.pairingId, "paired");
    return {
      node,
      nodeToken,
      wsPath: "/ws/node",
    };
  }

  revokeNode(nodeKey: string): { deleted: true; id: string } {
    const deleted = this.store.deletePairing(nodeKey);
    if (!deleted) {
      throw AppError.notFound("NODE_NOT_FOUND", `边缘节点不存在: ${nodeKey}`);
    }

    const pairingId = deleted.pairingId;
    const live = this.sessions.get(pairingId);
    if (live) {
      this.sessions.delete(pairingId);
      this.rejectAllPendingRpcs(live, `边缘节点「${deleted.name || deleted.label}」已被吊销配对`);
      try {
        live.ws.close(1008, "pairing_revoked");
      } catch {
        // already closed
      }
    }

    // Broadcast NODE_OFFLINE before clearing subscribers so active RemoteEdgeAdapter turns reject immediately
    this.broadcastNodeOfflineToSubscribers(pairingId, "边缘设备已断开连接");

    // Clear all browser bot subscribers belonging to this revoked pairing
    const prefix = `${pairingId}::`;
    for (const key of [...this.botSubscribers.keys()]) {
      if (key.startsWith(prefix)) {
        this.botSubscribers.delete(key);
      }
    }

    this.emitNodeEvent(pairingId, "revoked");
    return { deleted: true, id: pairingId };
  }

  // ── Edge Node WebSocket Lifecycle (`/ws/node`) ─────────────────────────────

  handleNodeWsOpen(ws: EdgeNodeSocketLike): void {
    const pairingId = ws.data?.pairingId?.trim();
    if (!pairingId) {
      try {
        ws.close(1008, "missing_pairing_id");
      } catch {
        // ignore
      }
      return;
    }

    const pairing = this.store.getByPairingId(pairingId);
    if (!pairing) {
      try {
        ws.close(1008, "invalid_pairing");
      } catch {
        // ignore
      }
      return;
    }

    // Smoothly replace any stale socket for the same pairingId to prevent ghost sessions
    const existing = this.sessions.get(pairingId);
    if (existing && !this.isSameSocket(existing.ws, ws)) {
      this.sessions.delete(pairingId);
      this.rejectAllPendingRpcs(existing, "边缘节点已建立新连接，旧会话已关闭");
      try {
        existing.ws.close(1001, "replaced_by_new_connection");
      } catch {
        // ignore
      }
    }

    const nowIso = this.nowFn().toISOString();
    const session: LiveEdgeNodeSession = {
      pairingId,
      ws,
      connectedAt: nowIso,
      lastSeenAt: nowIso,
      nodeId: pairing.nodeId,
      name: pairing.name,
      hostname: pairing.hostname,
      os: pairing.os,
      arch: pairing.arch,
      version: pairing.version,
      bots: pairing.botsSnapshot ? [...pairing.botsSnapshot] : [],
      detectedFrameworks: pairing.detectedFrameworks ? [...pairing.detectedFrameworks] : [],
      ...(pairing.gitEngine ? { gitEngine: pairing.gitEngine } : {}),
      pendingRpcs: new Map(),
    };
    this.sessions.set(pairingId, session);

    this.safeSend(ws, {
      type: "hub_welcome",
      pairingId,
      hubVersion: this.hubVersion,
      ts: nowIso,
    });

    nodesLogger.info("边缘节点已建立联邦 WebSocket 连接", { pairingId, label: pairing.label });
    this.emitNodeEvent(pairingId, "connected");
  }

  handleNodeWsMessage(ws: EdgeNodeSocketLike, rawMsg: string | Buffer): void {
    const pairingId = ws.data?.pairingId?.trim();
    if (!pairingId) return;
    const session = this.sessions.get(pairingId);
    if (!session || !this.isSameSocket(session.ws, ws)) return;

    let rawByteLen = 0;
    let parsed: Record<string, unknown>;
    try {
      rawByteLen = typeof rawMsg === "string" ? Buffer.byteLength(rawMsg, "utf-8") : rawMsg.byteLength;
      const text = typeof rawMsg === "string" ? rawMsg : rawMsg.toString("utf-8");
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      nodesLogger.warn("忽略无法解析的边缘节点 WS 帧", { pairingId });
      return;
    }

    const nowIso = this.nowFn().toISOString();
    session.lastSeenAt = nowIso;
    const msgType = typeof parsed.type === "string" ? parsed.type : "";

    if (msgType === "ping") {
      this.safeSend(ws, { type: "pong" });
      return;
    }
    if (msgType === "pong") {
      return;
    }

    if (msgType === "node_hello") {
      if (typeof parsed.nodeId === "string" && parsed.nodeId.trim()) {
        session.nodeId = parsed.nodeId.trim();
      }
      if (typeof parsed.name === "string" && parsed.name.trim()) {
        session.name = parsed.name.trim();
      }
      if (typeof parsed.hostname === "string" && parsed.hostname.trim()) {
        session.hostname = parsed.hostname.trim();
      }
      if (typeof parsed.os === "string" && parsed.os.trim()) {
        session.os = parsed.os.trim();
      }
      if (typeof parsed.arch === "string" && parsed.arch.trim()) {
        session.arch = parsed.arch.trim();
      }
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        session.version = parsed.version.trim();
      }
      if (Array.isArray(parsed.bots)) {
        session.bots = parsed.bots as NodeBotView[];
      }
      if (Array.isArray(parsed.detectedFrameworks)) {
        session.detectedFrameworks = parsed.detectedFrameworks as DetectedFramework[];
      }
      const parsedGitEngine = normalizeGitEngineInfo(parsed.gitEngine);
      if (parsedGitEngine) {
        session.gitEngine = parsedGitEngine;
      }

      this.store.updateMetadata(pairingId, {
        nodeId: session.nodeId,
        name: session.name,
        hostname: session.hostname,
        os: session.os,
        arch: session.arch,
        version: session.version,
        botsSnapshot: session.bots,
        detectedFrameworks: session.detectedFrameworks,
        ...(session.gitEngine ? { gitEngine: session.gitEngine } : {}),
        lastSeenAt: nowIso,
      });

      // Re-establish any active remote bot stream subscriptions after node reconnect
      const prefix = `${pairingId}::`;
      for (const [key, listeners] of this.botSubscribers.entries()) {
        if (key.startsWith(prefix) && listeners.size > 0) {
          const botId = key.slice(prefix.length);
          this.safeSend(ws, { type: "sub_bot", botId });
        }
      }

      nodesLogger.info("边缘节点已完成 node_hello 注册", {
        pairingId,
        nodeId: session.nodeId,
        name: session.name,
        botCount: session.bots.length,
      });
      this.emitNodeEvent(pairingId, "info_updated");
      return;
    }

    if (msgType === "node_event") {
      const ev = parsed.event as Record<string, unknown> | undefined;
      if (!ev || typeof ev !== "object") return;
      const evType = typeof ev.type === "string" ? ev.type : "";

      if (evType === "bot_updated") {
        if (Array.isArray(ev.bots)) {
          session.bots = ev.bots as NodeBotView[];
        } else if (ev.deleted === true && typeof ev.botId === "string") {
          session.bots = session.bots.filter((b) => getNodeBotId(b) !== ev.botId);
        } else if (ev.bot && typeof ev.bot === "object") {
          const updatedBot = ev.bot as NodeBotView;
          const updatedId = getNodeBotId(updatedBot);
          if (updatedId) {
            const idx = session.bots.findIndex((b) => getNodeBotId(b) === updatedId);
            if (idx === -1) {
              session.bots = [...session.bots, updatedBot];
            } else {
              const next = [...session.bots];
              next[idx] = updatedBot;
              session.bots = next;
            }
          }
        }
        this.store.updateMetadata(pairingId, {
          botsSnapshot: session.bots,
          lastSeenAt: nowIso,
        });
        this.emitNodeEvent(pairingId, "bots_updated");
        return;
      }

      if (evType === "node_updated") {
        let botsChanged = false;
        if (Array.isArray(ev.bots)) {
          session.bots = ev.bots as NodeBotView[];
          botsChanged = true;
        }
        if (typeof ev.name === "string" && ev.name.trim()) {
          session.name = ev.name.trim();
        }
        if (Array.isArray(ev.detectedFrameworks)) {
          session.detectedFrameworks = ev.detectedFrameworks as DetectedFramework[];
        }
        const evGitEngine = normalizeGitEngineInfo(ev.gitEngine);
        if (evGitEngine) {
          session.gitEngine = evGitEngine;
        }
        this.store.updateMetadata(pairingId, {
          name: session.name,
          botsSnapshot: session.bots,
          detectedFrameworks: session.detectedFrameworks,
          ...(session.gitEngine ? { gitEngine: session.gitEngine } : {}),
          lastSeenAt: nowIso,
        });
        this.emitNodeEvent(pairingId, botsChanged ? "bots_updated" : "info_updated");
      }
      return;
    }

    if (msgType === "bot_event") {
      const botId = typeof parsed.botId === "string" ? parsed.botId.trim() : "";
      const event = parsed.event as NodeBotStreamEvent | undefined;
      if (!botId || !event || typeof event !== "object") return;
      const listeners = this.botSubscribers.get(this.subKey(pairingId, botId));
      if (!listeners || listeners.size === 0) return;
      for (const listener of [...listeners]) {
        try {
          listener(event);
        } catch {
          // isolate broken browser subscriber
        }
      }
      return;
    }

    if (msgType === "rpc_response") {
      const reqId = typeof parsed.reqId === "string" ? parsed.reqId : "";
      if (!reqId) return;
      const pending = session.pendingRpcs.get(reqId);
      if (!pending) return;
      session.pendingRpcs.delete(reqId);
      clearTimeout(pending.timer);

      if (parsed.ok === true) {
        pending.resolve(parsed.data);
      } else {
        const errObj = (parsed.error && typeof parsed.error === "object"
          ? parsed.error
          : {}) as { code?: unknown; message?: unknown };
        pending.reject(mapRemoteRpcError(errObj.code, errObj.message));
      }
      return;
    }

    if (msgType === "mcp_request") {
      const reqId = typeof parsed.reqId === "string" ? parsed.reqId.trim() : "";
      if (!reqId) return;
      const botId = typeof parsed.botId === "string" ? parsed.botId.trim() : "";
      const methodRaw = typeof parsed.method === "string" ? parsed.method.trim().toUpperCase() : "";
      const body = parsed.body;
      const reqBodyId =
        body && typeof body === "object" && !Array.isArray(body)
          ? ((body as { id?: unknown }).id ?? null)
          : null;

      const sendMcpResponse = (status: number, respBody?: unknown) => {
        const framePayload = {
          type: "mcp_response",
          reqId,
          status,
          ...(respBody !== undefined ? { body: respBody } : {}),
        };
        const serialized = JSON.stringify(framePayload);
        if (Buffer.byteLength(serialized, "utf-8") > MAX_MCP_TUNNEL_FRAME_BYTES) {
          this.safeSend(ws, {
            type: "mcp_response",
            reqId,
            status: 413,
            body: {
              jsonrpc: "2.0",
              id: reqBodyId,
              error: { code: -32000, message: "MCP 响应体积超过 4 MiB 隧道上限" },
            },
          });
          return;
        }
        try {
          ws.send(serialized);
        } catch {
          // ignore send error on closed socket
        }
      };

      if (rawByteLen > MAX_MCP_TUNNEL_FRAME_BYTES) {
        sendMcpResponse(413, {
          jsonrpc: "2.0",
          id: reqBodyId,
          error: { code: -32000, message: "MCP 请求体积超过 4 MiB 隧道上限" },
        });
        return;
      }

      if (methodRaw !== "POST" && methodRaw !== "DELETE") {
        sendMcpResponse(405, {
          jsonrpc: "2.0",
          id: reqBodyId,
          error: { code: -32600, message: "Method Not Allowed: 仅支持 POST 或 DELETE" },
        });
        return;
      }

      if (!this.handleMcpTunnelRequest) {
        sendMcpResponse(503, {
          jsonrpc: "2.0",
          id: reqBodyId,
          error: { code: -32003, message: "MCP 隧道处理器未配置" },
        });
        return;
      }

      void this.handleMcpTunnelRequest({
        pairingId,
        reqId,
        botId,
        method: methodRaw,
        body,
      })
        .then((res) => {
          sendMcpResponse(res.status, res.body);
        })
        .catch((err) => {
          nodesLogger.warn("处理边缘 MCP 隧道请求异常", { pairingId, botId, reqId, err });
          sendMcpResponse(500, {
            jsonrpc: "2.0",
            id: reqBodyId,
            error: {
              code: -32603,
              message: err instanceof Error ? err.message : String(err),
            },
          });
        });
    }
  }

  handleNodeWsClose(ws: EdgeNodeSocketLike): void {
    const pairingId = ws.data?.pairingId?.trim();
    if (!pairingId) return;
    const session = this.sessions.get(pairingId);
    if (!session || !this.isSameSocket(session.ws, ws)) return;

    this.sessions.delete(pairingId);
    this.rejectAllPendingRpcs(session, "边缘节点已断开连接");
    this.broadcastNodeOfflineToSubscribers(pairingId, "边缘设备已断开连接");
    this.store.updateMetadata(pairingId, { lastSeenAt: this.nowFn().toISOString() });
    nodesLogger.info("边缘节点已断开联邦连接", { pairingId, nodeId: session.nodeId });
    this.emitNodeEvent(pairingId, "disconnected");
  }

  // ── Remote RPC Proxy (12 Methods) ──────────────────────────────────────────

  async callRpc<T = unknown>(
    nodeKey: string,
    method: EdgeNodeRpcMethod,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<T> {
    const pairing = this.resolveNode(nodeKey);
    if (!pairing) {
      throw AppError.notFound("NODE_NOT_FOUND", `边缘节点不存在: ${nodeKey}`);
    }

    const session = this.sessions.get(pairing.pairingId);
    if (!session) {
      throw new AppError(
        503,
        "NODE_OFFLINE",
        `边缘节点「${pairing.name || pairing.label}」当前不在线`,
      );
    }

    const effectiveTimeout =
      timeoutMs !== undefined
        ? Math.max(10, Math.floor(timeoutMs))
        : method === "git_sync" || method === "git_push_branch"
          ? this.gitRpcTimeoutMs
          : method === "start_bot" || method === "restart_bot"
            ? this.startRpcTimeoutMs
            : this.defaultRpcTimeoutMs;

    const reqId = `rpc_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;

    const result = await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        session.pendingRpcs.delete(reqId);
        reject(
          new AppError(
            504,
            "NODE_RPC_TIMEOUT",
            `边缘节点「${session.name || pairing.label}」执行 ${method} 超时 (${effectiveTimeout}ms)`,
          ),
        );
      }, effectiveTimeout);
      timer.unref?.();

      session.pendingRpcs.set(reqId, {
        reqId,
        method,
        resolve: resolve as (data: unknown) => void,
        reject,
        timer,
      });

      const ok = this.safeSend(session.ws, {
        type: "rpc_request",
        reqId,
        method,
        params,
      });
      if (!ok) {
        clearTimeout(timer);
        session.pendingRpcs.delete(reqId);
        reject(
          new AppError(
            503,
            "NODE_OFFLINE",
            `边缘节点「${session.name || pairing.label}」连接发送失败`,
          ),
        );
      }
    });

    // Keep in-memory bots list optimistically fresh on mutating RPC responses
    this.applyRpcBotsCacheUpdate(session, method, result);
    return result;
  }

  private applyRpcBotsCacheUpdate(
    session: LiveEdgeNodeSession,
    method: EdgeNodeRpcMethod,
    data: unknown,
  ): void {
    if (!data || typeof data !== "object") return;
    if (method === "list_bots" && Array.isArray((data as { bots?: unknown }).bots)) {
      session.bots = (data as { bots: NodeBotView[] }).bots;
      return;
    }
    if (
      method === "create_bot" ||
      method === "update_bot" ||
      method === "start_bot" ||
      method === "stop_bot" ||
      method === "restart_bot"
    ) {
      const bot = data as NodeBotView;
      const botId = getNodeBotId(bot);
      if (botId) {
        const idx = session.bots.findIndex((b) => getNodeBotId(b) === botId);
        if (idx === -1) {
          session.bots = [...session.bots, bot];
        } else {
          const next = [...session.bots];
          next[idx] = bot;
          session.bots = next;
        }
      }
      return;
    }
    if (method === "delete_bot") {
      const id = (data as { id?: unknown }).id;
      if (typeof id === "string" && id) {
        session.bots = session.bots.filter((b) => getNodeBotId(b) !== id);
      }
    }
  }

  // ── Reference-Counted Remote Bot Stream Subscriptions ──────────────────────

  getNodeBotSubscriberCount(nodeKey: string, botId: string): number {
    const pairing = this.resolveNode(nodeKey);
    if (!pairing) return 0;
    return this.botSubscribers.get(this.subKey(pairing.pairingId, botId.trim()))?.size ?? 0;
  }

  subscribeNodeBot(
    nodeKey: string,
    botId: string,
    listener: (ev: NodeBotStreamEvent) => void,
  ): {
    pairingId: string;
    initialEvent: NodeBotStreamEvent;
    unsubscribe: () => void;
  } {
    const pairing = this.resolveNode(nodeKey);
    if (!pairing) {
      throw AppError.notFound("NODE_NOT_FOUND", `边缘节点不存在: ${nodeKey}`);
    }
    const cleanBotId = botId.trim();
    if (!cleanBotId) {
      throw AppError.badRequest("botId 不能为空", "VALIDATION_ERROR", { field: "botId" });
    }

    const pairingId = pairing.pairingId;
    const key = this.subKey(pairingId, cleanBotId);
    let set = this.botSubscribers.get(key);
    const wasEmpty = !set || set.size === 0;
    if (!set) {
      set = new Set();
      this.botSubscribers.set(key, set);
    }
    set.add(listener);

    const session = this.sessions.get(pairingId);
    if (wasEmpty && session) {
      this.safeSend(session.ws, { type: "sub_bot", botId: cleanBotId });
    }

    const botSnapshot = session?.bots.find((b) => getNodeBotId(b) === cleanBotId);
    const snap = getNodeBotStatusAndTurns(botSnapshot);
    const initialEvent: NodeBotStreamEvent = {
      type: "connected",
      botId: cleanBotId,
      status: session ? snap.status : "offline",
      activeTurns: snap.activeTurns,
      ts: this.nowFn().toISOString(),
    };

    let unsubscribed = false;
    const unsubscribe = () => {
      if (unsubscribed) return;
      unsubscribed = true;
      const current = this.botSubscribers.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.botSubscribers.delete(key);
        const live = this.sessions.get(pairingId);
        if (live) {
          this.safeSend(live.ws, { type: "unsub_bot", botId: cleanBotId });
        }
      }
    };

    return { pairingId, initialEvent, unsubscribe };
  }

  // ── Shutdown / Teardown ────────────────────────────────────────────────────

  closeAllConnections(): number {
    const snapshot = [...this.sessions.values()];
    this.sessions.clear();
    for (const session of snapshot) {
      this.rejectAllPendingRpcs(session, "中心 Hub 正在关闭");
      this.broadcastNodeOfflineToSubscribers(session.pairingId, "边缘设备已断开连接");
      try {
        session.ws.close(1001, "server_shutdown");
      } catch {
        // ignore
      }
    }
    return snapshot.length;
  }

  stop(): void {
    this.closeAllConnections();
    this.botSubscribers.clear();
  }
}
