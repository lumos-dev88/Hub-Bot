/**
 * DevTailor HTTP/SSE server (loopback only), ported from devtailor-bridge
 * `ws-server.ts` — phase 1 subset: guard, /events, /activate, /health,
 * /browser-action-result, /review (inbound only). See DEVTAILOR.md.
 *
 * Logging goes through the injected `log` (hub.log → hub.log file). Nothing here
 * may write to stdout.
 */

import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";

import { BrowserActionRouter } from "./browser-action-router.js";
import type { BrowserActionName, BrowserActionResult } from "./browser-action-types.js";
import { formatDenyLog, guardRequest } from "./guard.js";

/** Bumped when the extension <-> hub HTTP/SSE contract changes incompatibly. */
export const DEVTAILOR_PROTOCOL_VERSION = 1;
export const DEFAULT_DEVTAILOR_PORT = 34781;
export const ACTIVE_CLIENT_GRACE_MS = 3000;
const MAX_BODY_BYTES = 12 * 1024 * 1024;
const MAX_PENDING_TURNS_PER_CLIENT = 10;

/** Review handed to the Hub (becomes an InboundMessage in plugin.ts). */
export interface DevTailorReview {
  turnId: string;
  clientId: string;
  pageUrl: string;
  content: string;
}

export interface DevTailorServerOptions {
  /** 0 = random free port (tests). Default 34781 (the extension hardcodes it). */
  port?: number;
  log?: (msg: string) => void;
  onReview?: (review: DevTailorReview) => void;
  /** Called after /cancel ended an in-flight turn (plugin pushes kind=cancel to Claude). */
  onCancel?: (cancel: { turnId: string; clientId: string }) => void;
  /** SSE disconnect grace before the active tab is released. Default 3000ms. */
  activeClientGraceMs?: number;
  browserActionTimeoutMs?: number;
}

interface SseClient {
  id: string;
  res: ServerResponse;
}

interface Turn {
  clientId: string;
  createdAt: number;
  /** Tail of the last streamed segment (null before the first reply); drives paragraph separators. */
  tail: string | null;
}

export type ReplyResult = { ok: true; turnId: string } | { ok: false; error: string };

/** Separator so consecutive reply segments never glue into one line (appendAssistantDelta). */
export function segmentSeparator(prevTail: string | null): string {
  if (prevTail === null || prevTail === "") return "";
  if (prevTail.endsWith("\n\n")) return "";
  if (prevTail.endsWith("\n")) return "\n";
  return "\n\n";
}

class BodyError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export class DevTailorServer {
  readonly router: BrowserActionRouter;
  readonly instanceId = randomUUID();
  private server: http.Server | null = null;
  private port: number;
  private clients = new Map<string, SseClient>();
  private turns = new Map<string, Turn>();
  private releaseTimers = new Set<ReturnType<typeof setTimeout>>();
  private allowedOrigins = new WeakMap<ServerResponse, string>();
  private readonly log: (msg: string) => void;
  private readonly graceMs: number;

  constructor(private readonly options: DevTailorServerOptions = {}) {
    this.port = options.port ?? DEFAULT_DEVTAILOR_PORT;
    this.log = options.log ?? (() => {});
    this.graceMs = options.activeClientGraceMs ?? ACTIVE_CLIENT_GRACE_MS;
    this.router = new BrowserActionRouter(
      (clientId, event) => this.send(clientId, event as unknown as Record<string, unknown>),
      options.browserActionTimeoutMs ?? 15000,
      this.log,
    );
  }

  get listeningPort(): number {
    return this.port;
  }

  /** Resolves with the bound port. Rejects (e.g. EADDRINUSE) without killing anything else. */
  start(): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this.handleRequest(req, res).catch((err) => {
          this.log(`request error: ${err instanceof Error ? err.message : String(err)}`);
          if (!res.headersSent) this.sendJson(res, 500, { error: "Internal error" });
          else res.end();
        });
      });
      server.once("error", reject);
      // Loopback only. Never bind 0.0.0.0 / ::.
      server.listen(this.port, "127.0.0.1", () => {
        server.off("error", reject);
        const addr = server.address();
        if (addr && typeof addr === "object") this.port = addr.port;
        this.server = server;
        resolve(this.port);
      });
    });
  }

  async stop(): Promise<void> {
    for (const t of this.releaseTimers) clearTimeout(t);
    this.releaseTimers.clear();
    this.router.stop();
    for (const c of this.clients.values()) c.res.end();
    this.clients.clear();
    this.turns.clear();
    const server = this.server;
    this.server = null;
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
  }

  // ── Public API used by the plugin ────────────────────────────────────────

  runBrowserAction(action: BrowserActionName, params: Record<string, unknown> = {}): Promise<BrowserActionResult> {
    return this.router.run(action, params);
  }

  hasClient(clientId: string): boolean {
    return this.clients.has(clientId);
  }

  /** Most recent in-flight turn for a client (or across all clients when omitted). */
  latestTurnFor(clientId?: string): string | null {
    let best: [string, number] | null = null;
    for (const [id, t] of this.turns) {
      if ((clientId === undefined || t.clientId === clientId) && (!best || t.createdAt >= best[1])) best = [id, t.createdAt];
    }
    return best ? best[0] : null;
  }

  /**
   * Reply path (`reply` tool semantics, see DOM-Review docs/HANDOFF.md): stream `text` to the
   * turn's client with a paragraph separator between segments; `final` emits the single `done`.
   * turn_id defaults to the latest in-flight turn. Never throws; returns an error result for
   * unknown/finished turns, missing turns, empty calls and disconnected clients.
   */
  handleReply(input: { turnId?: string; text?: string; final?: boolean }): ReplyResult {
    const { text, final } = input;
    if ((text === undefined || text === null) && final === undefined) {
      return { ok: false, error: "reply needs text and/or final" };
    }
    const explicit = typeof input.turnId === "string" && input.turnId !== "";
    const turnId = explicit ? input.turnId! : this.latestTurnFor();
    if (!turnId) return { ok: false, error: "No active turn to reply to." };
    const turn = this.turns.get(turnId);
    if (!turn) return { ok: false, error: `Turn ${turnId} is not active (finished, cancelled, timed out or unknown). Do not reply to it.` };
    const isFinal = final === true;
    if (!this.clients.has(turn.clientId)) {
      if (isFinal) this.turns.delete(turnId);
      return { ok: false, error: `Turn ${turnId}: the browser tab is disconnected.` };
    }
    if (typeof text === "string" && text) {
      const delta = segmentSeparator(turn.tail) + text;
      turn.tail = text;
      this.send(turn.clientId, { type: "stream", turnId, delta, appendAssistantDelta: true });
    }
    if (isFinal) {
      this.turns.delete(turnId);
      this.send(turn.clientId, { type: "done", turnId, reason: "end_turn" });
    }
    return { ok: true, turnId };
  }

  /** Back-compat boolean wrapper used by plugin.send(). */
  reply(turnId: string, text: string, final = true): boolean {
    return this.handleReply({ turnId, text, final }).ok;
  }

  /** Cancel the client's latest in-flight turn. Returns the cancelled turn id, or null. */
  cancelLatest(clientId: string): string | null {
    const turnId = this.latestTurnFor(clientId);
    if (!turnId) return null;
    this.turns.delete(turnId);
    this.send(clientId, { type: "tool_status", tabId: clientId, toolStatus: "canceled" });
    this.send(clientId, { type: "done", turnId, tabId: clientId, summary: "Cancelled", reason: "cancelled" });
    return turnId;
  }

  // ── Routing ──────────────────────────────────────────────────────────────

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url || "/", `http://127.0.0.1:${this.port}`);
    const guard = guardRequest(req, url.pathname, this.port);
    if (!guard.allowed) {
      this.log(formatDenyLog(req, url.pathname, guard.reason));
      res.writeHead(guard.status, { "Content-Type": "application/json", Vary: "Origin" });
      res.end(JSON.stringify({ error: "Forbidden", reason: guard.reason }));
      req.resume(); // do not keep reading a refused body
      return;
    }
    if (guard.origin) this.allowedOrigins.set(res, guard.origin);

    // Never `*`: only an Origin that passed validation is echoed back.
    res.setHeader("Vary", "Origin");
    const origin = this.allowedOrigins.get(res);
    if (origin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-DevTailor-Client");
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const route = `${req.method} ${url.pathname}`;
    switch (route) {
      case "GET /events":
        return this.handleEvents(url, req, res);
      case "POST /review":
        return this.handleReview(req, res);
      case "POST /cancel":
        return this.handleCancel(req, res);
      case "POST /activate":
        return this.handleActivate(req, res);
      case "POST /browser-action-result":
        return this.handleBrowserActionResult(req, res);
      case "GET /health":
        return this.handleHealth(res, guard.trusted);
      default:
        this.sendJson(res, 404, { error: "Not found" });
    }
  }

  private handleHealth(res: ServerResponse, trusted: boolean): void {
    if (!trusted) {
      // No Origin / foreign Origin: liveness only. Do not add pid, paths or titles.
      this.sendJson(res, 200, { ok: true, protocolVersion: DEVTAILOR_PROTOCOL_VERSION });
      return;
    }
    this.sendJson(res, 200, {
      ok: true,
      protocolVersion: DEVTAILOR_PROTOCOL_VERSION,
      hubInstanceId: this.instanceId,
      activeClientId: this.router.activeClientId,
      isProcessing: this.turns.size > 0,
    });
  }

  private handleEvents(url: URL, req: IncomingMessage, res: ServerResponse): void {
    const clientId = url.searchParams.get("clientId") || "default";
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(": connected\n\n");

    const previous = this.clients.get(clientId);
    if (previous) previous.res.end();
    this.clients.set(clientId, { id: clientId, res });
    this.log(`[SSE] Client connected: ${clientId}`);
    this.send(clientId, {
      type: "connected",
      tabId: clientId,
      activeClientId: this.router.activeClientId,
      isActiveClient: this.router.activeClientId === clientId,
      hubInstanceId: this.instanceId,
    });

    req.on("close", () => {
      const current = this.clients.get(clientId);
      if (current?.res !== res) return;
      this.clients.delete(clientId);
      this.broadcastActiveClient();
      this.log(`[SSE] Client disconnected: ${clientId}`);
      this.scheduleActiveClientRelease(clientId);
    });
  }

  /** A short grace lets a refreshed page reconnect and keep ownership; then release. */
  private scheduleActiveClientRelease(clientId: string): void {
    if (this.router.activeClientId !== clientId) return;
    const timer = setTimeout(() => {
      this.releaseTimers.delete(timer);
      if (this.clients.has(clientId)) return;
      if (this.router.activeClientId !== clientId) return;
      this.router.deactivate(clientId);
      this.broadcastActiveClient();
      this.log(`[SSE] Active client released after disconnect: ${clientId}`);
    }, this.graceMs);
    timer.unref();
    this.releaseTimers.add(timer);
  }

  private async handleActivate(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const msg = (await this.readJson(req)) as { clientId?: string; tabId?: string };
      const clientId = msg.clientId || msg.tabId || "default";
      if (!this.clients.has(clientId)) {
        this.sendJson(res, 409, { ok: false, error: "SSE client is not connected" });
        return;
      }
      this.router.activate(clientId, null, null);
      this.broadcastActiveClient();
      this.sendJson(res, 200, { ok: true, activeClientId: clientId });
    } catch (err) {
      this.sendBodyError(res, err, "Invalid request");
    }
  }

  private async handleBrowserActionResult(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const result = (await this.readJson(req)) as BrowserActionResult;
      if (!result || typeof result.requestId !== "string") {
        this.sendJson(res, 400, { error: "Missing browser action requestId" });
        return;
      }
      const accepted = this.router.receiveResult(result);
      this.sendJson(res, accepted ? 200 : 404, { ok: accepted });
    } catch (err) {
      this.sendBodyError(res, err, "Invalid browser action result");
    }
  }

  private async handleReview(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const msg = (await this.readJson(req)) as {
        type?: string;
        clientId?: string;
        tabId?: string;
        payload?: { pageUrl?: unknown; userIntent?: unknown; items?: unknown };
      };
      if (msg.type !== "review" || !msg.payload || typeof msg.payload !== "object") {
        this.sendJson(res, 400, { error: "Missing review payload" });
        return;
      }
      const clientId = msg.clientId || msg.tabId || "default";
      if (!this.clients.has(clientId)) {
        this.sendJson(res, 409, { error: "SSE client is not connected" });
        return;
      }
      let pending = 0;
      for (const t of this.turns.values()) if (t.clientId === clientId) pending++;
      if (pending >= MAX_PENDING_TURNS_PER_CLIENT) {
        this.sendJson(res, 429, {
          ok: false,
          error: `Review queue full (max ${MAX_PENDING_TURNS_PER_CLIENT}). Wait for current reviews to complete.`,
          queueDepth: pending,
          maxDepth: MAX_PENDING_TURNS_PER_CLIENT,
        });
        return;
      }
      const turnId = randomUUID().replace(/-/g, "").slice(0, 12);
      const pageUrl = typeof msg.payload.pageUrl === "string" ? msg.payload.pageUrl : "";
      this.turns.set(turnId, { clientId, createdAt: Date.now(), tail: null });
      this.sendJson(res, 202, { ok: true, queued: pending > 0, queueDepth: pending + 1, turnId });
      try {
        this.options.onReview?.({ turnId, clientId, pageUrl, content: buildReviewContent(msg.payload) });
      } catch (err) {
        this.log(`onReview failed: ${err instanceof Error ? err.message : String(err)}`);
        this.send(clientId, { type: "error", turnId, message: "Hub failed to accept the review" });
        this.turns.delete(turnId);
      }
    } catch (err) {
      this.sendBodyError(res, err, "Invalid request body");
    }
  }

  private async handleCancel(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const msg = (await this.readJson(req)) as { clientId?: string; tabId?: string };
      const clientId = msg.clientId || msg.tabId || "default";
      const turnId = this.cancelLatest(clientId);
      if (!turnId) {
        this.sendJson(res, 200, { ok: true, canceled: false, reason: "not_running" });
        return;
      }
      this.sendJson(res, 200, { ok: true, canceled: true });
      try {
        this.options.onCancel?.({ turnId, clientId });
      } catch (err) {
        this.log(`onCancel failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    } catch (err) {
      this.sendBodyError(res, err, "Invalid request body");
    }
  }

  // ── Helpers ──────────────────────────────────────────────────────────────

  private broadcastActiveClient(): void {
    const activeClientId = this.router.activeClientId;
    for (const clientId of this.clients.keys()) {
      this.send(clientId, {
        type: "active_client",
        tabId: clientId,
        activeClientId,
        isActiveClient: activeClientId === clientId,
      });
    }
  }

  /** Returns false when the client is absent (router maps that to NO_ACTIVE_TAB). */
  private send(clientId: string, msg: Record<string, unknown>): boolean {
    const client = this.clients.get(clientId);
    if (!client || client.res.destroyed) return false;
    client.res.write(`data: ${JSON.stringify(msg)}\n\n`);
    return true;
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  }

  private sendBodyError(res: ServerResponse, err: unknown, fallback: string): void {
    if (err instanceof BodyError) this.sendJson(res, err.status, { ok: false, error: err.message });
    else this.sendJson(res, 400, { ok: false, error: fallback });
  }

  private readJson(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
    return new Promise((resolve, reject) => {
      let body = "";
      let tooLarge = false;
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => {
        if (tooLarge) return;
        body += chunk;
        if (body.length > maxBytes) {
          tooLarge = true;
          body = "";
        }
      });
      req.on("end", () => {
        if (tooLarge) return reject(new BodyError("Request body too large", 413));
        try {
          resolve(JSON.parse(body || "{}"));
        } catch {
          reject(new BodyError("Invalid JSON", 400));
        }
      });
      req.on("error", reject);
    });
  }
}

/** Minimal prompt text for phase 1 (screenshots / design docs / richer prompt are not migrated). */
export function buildReviewContent(payload: { pageUrl?: unknown; userIntent?: unknown; items?: unknown }): string {
  const lines: string[] = [];
  if (typeof payload.pageUrl === "string" && payload.pageUrl) lines.push(`Page: ${payload.pageUrl}`);
  if (typeof payload.userIntent === "string" && payload.userIntent) lines.push("", payload.userIntent);
  if (Array.isArray(payload.items) && payload.items.length) {
    lines.push("", "Selected elements:");
    payload.items.slice(0, 50).forEach((raw, i) => {
      const it = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      const parts = [`${i + 1}. ${String(it.selector ?? "")}`.trim()];
      if (typeof it.annotation === "string" && it.annotation) parts.push(`note: ${it.annotation}`);
      if (typeof it.text === "string" && it.text) parts.push(`text: ${it.text.slice(0, 200)}`);
      lines.push(parts.join(" | "));
    });
  }
  return lines.join("\n");
}
