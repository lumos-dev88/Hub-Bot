/**
 * DevTailor Per-Bot Pairing HTTP / SSE / WebSocket Server.
 *
 * Serves ONLY paired Hub-Bot devices (`exchangePairCode` + `verifyBotToken` +
 * `getBotHistory` + `onBotReview`), with no legacy passive Claude Instance fallback:
 *   - Request guard (`guard.ts`): Origin / `X-DevTailor-Client` + Host validation
 *   - `POST /pair`: LAN pair-code exchange (rate-limited)
 *   - `GET /events` & `WS /ws`: `botToken`-authenticated event streams
 *   - `POST /activate`: active browser tab selection
 *   - `POST /review`: `botToken`-authenticated UI review -> `onBotReview`
 *     (unpaired/invalid tokens uniformly return 401 `bot_not_paired` / `bot_token_invalid`)
 *   - `GET /sessions/active`: unified Hub-Bot history via `getBotHistory`
 *   - `GET /health`: liveness (untrusted) or paired routing snapshot (trusted)
 *   - `POST /browser-action-result` + `BrowserActionRouter` (all browser tools)
 *   - Extension routes mounted via `registerRoute` (`/element-targets`, `/design-docs`)
 *
 * Logging goes through the injected `log` callback; nothing writes to stdout.
 */

import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { EventEmitter } from "node:events";
import type { Duplex } from "node:stream";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";

import { DEFAULT_DEVTAILOR_PORT } from "../../core/env.js";
import type { BotMessageContext } from "../../bots/types.js";
import { SessionStore } from "./store/session-store.js";
import { BrowserActionRouter } from "./browser-action-router.js";
import type { BrowserActionName, BrowserActionResult } from "./browser-action-types.js";
import { DEVTAILOR_TOKEN_HEADER, formatDenyLog, guardRequest } from "./guard.js";
import { isLocalElementAction, runLocalElementAction } from "./element-local.js";
import { imagesDir as defaultImagesDir } from "./images.js";
import { buildReviewContent } from "./review-content.js";
import type { ReviewPromptPayload } from "./prompt-builder.js";
import type { DesignDocs } from "./design-docs.js";

export { DEFAULT_DEVTAILOR_PORT };

/** Bumped when the extension <-> hub HTTP/WS contract changes incompatibly. */
export const DEVTAILOR_PROTOCOL_VERSION = 1;
export const ACTIVE_CLIENT_GRACE_MS = 3000;
/**
 * Legacy header older clients still send. Intentionally NOT read anywhere: kept only in
 * the CORS allow-list so older extension builds do not fail preflight.
 */
export const DEVTAILOR_PROJECT_HEADER = "x-devtailor-project";
const MAX_BODY_BYTES = 12 * 1024 * 1024;
const CLIENT_HEARTBEAT_MS = 20_000;
/** Custom WebSocket close code when the same device+tab replaces its own previous socket. */
export const WS_CLOSE_REPLACED = 4001;

export interface ExchangedPairResult {
  botId: string;
  botToken: string;
  tokenId: string;
  botName?: string;
}

export interface PairedBotIdentity {
  botId: string;
  tokenId: string;
  label?: string;
  botName?: string;
}

export interface BotHistoryMessage {
  id: string;
  role: "user" | "assistant";
  type: "text";
  content: string;
  marks?: Array<{ index: number; selector: string; desc?: string; comment?: string }>;
  context?: BotMessageContext;
  timestamp: number;
}

export interface BotHistorySnapshot {
  botId: string;
  botName: string;
  messages: BotHistoryMessage[];
}

export interface BotReviewInput {
  botId: string;
  turnId: string;
  clientId: string;
  sessionId: string;
  content: string;
  displayText: string;
  context?: BotMessageContext;
  onToolStatus: (toolStatus: string) => void;
  replySink: (text: string, messageId?: string) => void;
}

export interface DevTailorServerOptions {
  /** 0 = random free port (tests). Default 34781. */
  port?: number;
  host?: string;
  allowLan?: boolean;
  exchangePairCode?: (code: string, deviceLabel?: string) => ExchangedPairResult | null;
  verifyBotToken?: (token: string) => PairedBotIdentity | null;
  getBotHistory?: (botId: string, limit?: number) => BotHistorySnapshot;
  onBotReview?: (review: BotReviewInput) => Promise<void>;
  log?: (msg: string) => void;
  /** Session store (element library + design-doc metadata). Omitted -> private `:memory:` store closed on stop. */
  store?: SessionStore;
  /** Directory review screenshots are written to (`<turnId>-<n>.<ext>`). Default: `imagesDir()`. */
  imagesDir?: string;
  /** Design-spec library asked for enabled DESIGN.md paths. */
  designDocs?: DesignDocs | null;
  /** Stream disconnect grace before the active tab is released. Default 3000ms. */
  activeClientGraceMs?: number;
  browserActionTimeoutMs?: number;
}

/** Context handed to routes registered through `registerRoute` (e.g. /element-targets, /design-docs). */
export interface DevTailorRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  /** Guard verdict: request carried a valid extension Origin / client header. */
  trusted: boolean;
  /** Values of `:name` segments of a parameterized route (e.g. DELETE /element-targets/:id). */
  params: Record<string, string>;
  readJson: (maxBytes?: number) => Promise<unknown>;
  sendJson: (status: number, body: unknown) => void;
  /** Shared SQLite store (global element library + design-doc settings). */
  store: SessionStore;
  log: (msg: string) => void;
}
export type DevTailorRouteHandler = (ctx: DevTailorRouteContext) => void | Promise<void>;

export interface DeviceViewport {
  width: number;
  height: number;
  dpr?: number;
}

interface StreamClient {
  id: string;
  rawTabId: string;
  botId?: string;
  deviceId?: string;
  deviceLabel?: string;
  platform?: string;
  url?: string;
  viewport?: DeviceViewport;
  connectedAt: string;
  lastSeenAt: number;
  sendJson: (msg: Record<string, unknown>) => boolean;
  close: (code?: number, reason?: string) => void;
  heartbeat?: ReturnType<typeof setInterval>;
}

/** Value of the `tool_status` stream event describing browser tool execution state. */
export type ToolStatusValue = "running" | "success" | "error" | "timeout";

class BodyError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export class DevTailorServer {
  private static readonly runningByPort = new Map<number, DevTailorServer>();

  static getRunningByPort(port: number): DevTailorServer | undefined {
    return DevTailorServer.runningByPort.get(port);
  }

  readonly router: BrowserActionRouter;
  readonly instanceId = randomUUID();
  readonly store: SessionStore;
  private readonly ownsStore: boolean;
  private server: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private port: number;
  private clients = new Map<string, StreamClient>();
  /** Design-spec library of /design-docs (set by DevTailorGateway after mountDesignDocs). */
  private designDocs: DesignDocs | null;
  /** Directory review screenshots are written to (default: `imagesDir()`). */
  private readonly imagesDirOption: string | null;
  private extraRoutes = new Map<string, DevTailorRouteHandler>();
  /** Parameterized routes (`:name` segments), matched after exact routes. */
  private patternRoutes: Array<{ method: string; segments: string[]; handler: DevTailorRouteHandler }> = [];
  private releaseTimers = new Set<ReturnType<typeof setTimeout>>();
  private allowedOrigins = new WeakMap<ServerResponse, string>();
  private readonly host: string;
  private readonly allowLan: boolean;
  private readonly pairAttempts = new Map<string, number[]>();
  private readonly log: (msg: string) => void;
  private readonly graceMs: number;

  constructor(private readonly options: DevTailorServerOptions = {}) {
    this.port = options.port ?? DEFAULT_DEVTAILOR_PORT;
    this.host = options.host ?? "127.0.0.1";
    this.allowLan = options.allowLan ?? false;
    this.log = options.log ?? (() => {});
    this.graceMs = options.activeClientGraceMs ?? ACTIVE_CLIENT_GRACE_MS;
    this.designDocs = options.designDocs ?? null;
    this.imagesDirOption = options.imagesDir ?? null;
    this.ownsStore = !options.store;
    this.store = options.store ?? new SessionStore(":memory:", { log: this.log });
    this.router = new BrowserActionRouter(
      (clientId, event) => this.send(clientId, event as unknown as Record<string, unknown>),
      options.browserActionTimeoutMs ?? 15000,
      this.log,
    );
  }

  get listeningPort(): number {
    return this.port;
  }

  /**
   * Extension point for mounted route groups (`/element-targets`, `/design-docs`).
   * `route` is `"METHOD /path"`. Registered routes run after the guard and before 404.
   */
  registerRoute(route: string, handler: DevTailorRouteHandler): void {
    const space = route.indexOf(" ");
    const method = route.slice(0, space);
    const pathPart = route.slice(space + 1);
    if (pathPart.split("/").some((seg) => seg.startsWith(":"))) {
      this.patternRoutes.push({ method, segments: pathPart.split("/"), handler });
      return;
    }
    this.extraRoutes.set(route, handler);
  }

  private matchPatternRoute(
    method: string,
    pathname: string,
  ): { handler: DevTailorRouteHandler; params: Record<string, string> } | null {
    const parts = pathname.split("/");
    for (const r of this.patternRoutes) {
      if (r.method !== method || r.segments.length !== parts.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < parts.length && ok; i++) {
        const seg = r.segments[i]!;
        if (seg.startsWith(":")) {
          if (!parts[i]) ok = false;
          else params[seg.slice(1)] = parts[i]!;
        } else if (seg !== parts[i]) {
          ok = false;
        }
      }
      if (ok) return { handler: r.handler, params };
    }
    return null;
  }

  /** Attach or detach the mounted design-spec library. */
  setDesignDocs(docs: DesignDocs | null): void {
    this.designDocs = docs;
  }

  /** Directory review screenshots are written to (`<dataDir>/images` by convention). */
  get imagesDir(): string {
    return this.imagesDirOption ?? defaultImagesDir();
  }

  /** Enabled DESIGN.md paths of the global design library (`[]` when none is mounted). */
  designDocPaths(): string[] {
    try {
      return this.designDocs?.getEnabledDesignDocPaths() ?? [];
    } catch (err) {
      this.log(`design docs lookup failed: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  }

  /** Resolves with the bound port. Rejects (e.g. `EADDRINUSE`) without killing anything else. */
  start(): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this.handleRequest(req, res).catch((err) => {
          this.log(`request error: ${err instanceof Error ? err.message : String(err)}`);
          if (!res.headersSent) this.sendJson(res, 500, { error: "Internal error" });
          else res.end();
        });
      });
      const wss = new WebSocketServer({ noServer: true });
      server.on("upgrade", (req, socket, head) => {
        this.handleWsUpgrade(wss, req, socket, head);
      });
      server.once("error", reject);
      server.listen(this.port, this.host, () => {
        server.off("error", reject);
        const addr = server.address();
        if (addr && typeof addr === "object") this.port = addr.port;
        this.server = server;
        this.wss = wss;
        DevTailorServer.runningByPort.set(this.port, this);
        resolve(this.port);
      });
    });
  }

  async stop(): Promise<void> {
    DevTailorServer.runningByPort.delete(this.port);
    for (const t of this.releaseTimers) clearTimeout(t);
    this.releaseTimers.clear();
    this.router.stop();
    for (const c of this.clients.values()) {
      if (c.heartbeat) clearInterval(c.heartbeat);
      c.close();
    }
    this.clients.clear();
    const wss = this.wss;
    this.wss = null;
    if (wss) {
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {
          /* ignore */
        }
      }
      try {
        wss.close();
      } catch {
        /* ignore */
      }
    }
    const server = this.server;
    this.server = null;
    if (server) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(done, 200);
        server.close(done);
        server.closeAllConnections?.();
      });
    }
    if (this.ownsStore) this.store.close();
  }

  // ── Public Browser Tool API ──────────────────────────────────────────────

  /**
   * Execute one browser action and emit `tool_status` frames (`running` before,
   * `success` / `error` / `timeout` after). Tool arguments and raw error messages
   * are never leaked into `tool_status` frames.
   */
  async runBrowserAction(
    action: BrowserActionName,
    params: Record<string, unknown> = {},
  ): Promise<BrowserActionResult> {
    const requestId = `tool_${randomUUID()}`;
    const startedAt = Date.now();
    const deviceQuery = typeof params.device === "string" ? params.device.trim() : "";
    let resolvedTargetClientId: string | undefined;
    if (deviceQuery && action !== "list_devices" && !isLocalElementAction(action)) {
      const resolved = this.resolveDeviceTarget(deviceQuery);
      if (!resolved.ok) {
        return { requestId, ok: false, error: resolved.error };
      }
      resolvedTargetClientId = resolved.clientId;
    }

    this.emitToolStatus({ toolName: action, requestId, toolStatus: "running" }, resolvedTargetClientId);
    try {
      const result = await this.dispatchBrowserAction(action, params, requestId, resolvedTargetClientId);
      const failed = !result.ok;
      const code = result.error?.code;
      this.emitToolStatus(
        {
          toolName: action,
          requestId: result.requestId || requestId,
          toolStatus: failed ? (code === "ACTION_TIMEOUT" ? "timeout" : "error") : "success",
          ...(failed ? { errorCode: code || "ACTION_FAILED" } : {}),
          durationMs: Math.max(0, Date.now() - startedAt),
        },
        resolvedTargetClientId,
      );
      return result;
    } catch (err) {
      this.emitToolStatus(
        {
          toolName: action,
          requestId,
          toolStatus: "error",
          errorCode: "ACTION_FAILED",
          durationMs: Math.max(0, Date.now() - startedAt),
        },
        resolvedTargetClientId,
      );
      throw err;
    }
  }

  /** Connected DevTailor browser devices/tabs snapshot (for `list_devices` and diagnostics). */
  listConnectedDevices(): {
    activeClientId: string | null;
    activeDeviceId: string | null;
    devices: Array<{
      clientId: string;
      deviceId: string | null;
      deviceLabel: string;
      platform: string | null;
      tabId: string;
      url: string | null;
      viewport: DeviceViewport | null;
      active: boolean;
      connectedAt: string;
    }>;
  } {
    const activeClientId = this.router.activeClientId;
    const activeClient = activeClientId ? this.clients.get(activeClientId) : undefined;
    const devices = [...this.clients.values()]
      .filter((c) => !c.rawTabId.startsWith("panel_"))
      .map((c) => ({
        clientId: c.id,
        deviceId: c.deviceId ?? null,
        deviceLabel: c.deviceLabel || c.deviceId || c.rawTabId,
        platform: c.platform ?? null,
        tabId: c.rawTabId,
        url: c.url ?? null,
        viewport: c.viewport ?? null,
        active: c.id === activeClientId,
        connectedAt: c.connectedAt,
      }));
    return {
      activeClientId,
      activeDeviceId: activeClient?.deviceId ?? null,
      devices,
    };
  }

  hasClient(clientId: string): boolean {
    return this.clients.has(clientId);
  }

  /**
   * In-process HTTP dispatch (Fastify `inject` style) used by tests when OS sandbox blocks
   * outbound loopback TCP `connect()` while still exercising the full guard + routing pipeline.
   */
  async injectHttp(opts: {
    method?: string;
    path: string;
    headers?: Record<string, string | undefined>;
    body?: string;
  }): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
    const normalizedHeaders: http.IncomingHttpHeaders = {};
    for (const [k, v] of Object.entries(opts.headers || {})) {
      if (v !== undefined) normalizedHeaders[k.toLowerCase()] = v;
    }

    const reqEmitter = new EventEmitter();
    const req = Object.assign(reqEmitter, {
      method: opts.method || "GET",
      url: opts.path,
      headers: normalizedHeaders,
      socket: { remoteAddress: "127.0.0.1" },
      setEncoding: () => req,
      resume: () => req,
      destroy: () => {
        reqEmitter.emit("close");
        return req;
      },
    }) as unknown as IncomingMessage;

    const resHeaders: http.IncomingHttpHeaders = {};
    let statusCode = 200;
    let headersSent = false;
    let writableEnded = false;
    let destroyed = false;
    let chunks = "";
    const resEmitter = new EventEmitter();
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((r) => {
      resolveDone = r;
    });

    const res = Object.assign(resEmitter, {
      get statusCode() {
        return statusCode;
      },
      set statusCode(v: number) {
        statusCode = v;
      },
      get headersSent() {
        return headersSent;
      },
      get writableEnded() {
        return writableEnded;
      },
      get destroyed() {
        return destroyed;
      },
      setHeader(name: string, value: string | string[]) {
        resHeaders[name.toLowerCase()] = value;
        return res;
      },
      getHeader(name: string) {
        return resHeaders[name.toLowerCase()];
      },
      writeHead(code: number, hdrs?: Record<string, string>) {
        statusCode = code;
        headersSent = true;
        if (hdrs) {
          for (const [k, v] of Object.entries(hdrs)) resHeaders[k.toLowerCase()] = v;
        }
        // For streaming SSE responses (text/event-stream), resolve once first data frame arrives.
        return res;
      },
      write(chunk: string | Buffer) {
        headersSent = true;
        const str = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        chunks += str;
        const ct = String(resHeaders["content-type"] || "");
        if (ct.includes("text/event-stream") && chunks.includes("\n\n")) {
          destroyed = true;
          resEmitter.emit("close");
          resolveDone();
        }
        return true;
      },
      end(chunk?: string | Buffer) {
        headersSent = true;
        if (chunk !== undefined) {
          chunks += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        }
        writableEnded = true;
        resEmitter.emit("close");
        resolveDone();
        return res;
      },
    }) as unknown as ServerResponse;

    const dispatchPromise = this.handleRequest(req, res);
    queueMicrotask(() => {
      if (opts.body !== undefined && opts.body.length > 0) {
        reqEmitter.emit("data", opts.body);
      }
      reqEmitter.emit("end");
    });
    await Promise.race([
      dispatchPromise.then(() => {
        if (writableEnded) resolveDone();
      }),
      donePromise,
    ]);
    await donePromise;
    return { status: statusCode, headers: resHeaders, text: chunks };
  }

  /** In-process WebSocket upgrade equivalent for sandboxed test environments. */
  injectWs(opts: {
    path: string;
    headers?: Record<string, string | undefined>;
  }):
    | { rejectedStatus: number }
    | {
        send: (text: string) => void;
        close: (code?: number, reason?: string) => void;
        onMessage: (fn: (text: string) => void) => void;
        onClose: (fn: (code: number, reason: string) => void) => void;
      } {
    const normalizedHeaders: http.IncomingHttpHeaders = {};
    for (const [k, v] of Object.entries(opts.headers || {})) {
      if (v !== undefined) normalizedHeaders[k.toLowerCase()] = v;
    }
    normalizedHeaders.host ??= `127.0.0.1:${this.port}`;

    const req = {
      method: "GET",
      url: opts.path,
      headers: normalizedHeaders,
      socket: { remoteAddress: "127.0.0.1" },
    } as unknown as IncomingMessage;

    const url = new URL(opts.path || "/", `http://127.0.0.1:${this.port}`);
    if (url.pathname !== "/ws") return { rejectedStatus: 404 };
    const guard = guardRequest(req, url.pathname, this.port, this.allowLan);
    if (!guard.allowed) {
      this.log(formatDenyLog(req, url.pathname, guard.reason));
      return { rejectedStatus: guard.status };
    }
    const rawTabId = url.searchParams.get("clientId") || "default";
    const wsToken = this.extractBotToken(req, url);
    const wsPairedBot = wsToken ? (this.options.verifyBotToken?.(wsToken) ?? null) : null;
    if (this.options.verifyBotToken && !wsPairedBot) {
      this.log(`[WS] Rejected unpaired/invalid token connection for ${rawTabId}`);
      return { rejectedStatus: 401 };
    }

    const clientId = this.resolveClientKey(rawTabId, wsPairedBot?.tokenId);
    const deviceLabel = wsPairedBot?.label || undefined;
    const rawPlatform = (url.searchParams.get("platform") || "").trim().slice(0, 24);
    const platform = /^[A-Za-z0-9 _.-]+$/.test(rawPlatform) ? rawPlatform : undefined;
    const initialUrl = this.sanitizeUrlMeta(url.searchParams.get("url"));
    const initialViewport = this.normalizeViewport(url.searchParams.get("viewport"));

    let open = true;
    const msgListeners: Array<(text: string) => void> = [];
    const closeListeners: Array<(code: number, reason: string) => void> = [];
    const bufferedFrames: string[] = [];

    const client: StreamClient = {
      id: clientId,
      rawTabId,
      botId: wsPairedBot?.botId,
      deviceId: wsPairedBot?.tokenId,
      deviceLabel,
      ...(platform ? { platform } : {}),
      ...(initialUrl ? { url: initialUrl } : {}),
      ...(initialViewport ? { viewport: initialViewport } : {}),
      connectedAt: new Date().toISOString(),
      lastSeenAt: Date.now(),
      sendJson: (msg) => {
        if (!open) return false;
        const text = JSON.stringify(msg);
        if (msgListeners.length === 0) bufferedFrames.push(text);
        else for (const fn of msgListeners) fn(text);
        return true;
      },
      close: (code = 1000, reason = "") => {
        if (!open) return;
        open = false;
        this.detachStreamClient(client, "WS", code, Buffer.from(reason, "utf8"));
        for (const fn of closeListeners) fn(code, reason);
      },
    };

    this.attachStreamClient(client, wsPairedBot, "WS", () => {
      if (!open) return;
      client.sendJson({ type: "ping", ts: Date.now() });
    });

    return {
      send: (text: string) => {
        if (!open) return;
        try {
          const parsed = JSON.parse(text) as { type?: string; url?: unknown; viewport?: unknown };
          if (parsed.type === "ping") {
            client.sendJson({ type: "pong", ts: Date.now() });
          } else if (parsed.type === "tab_meta") {
            const nextUrl = this.sanitizeUrlMeta(parsed.url);
            const nextVp = this.normalizeViewport(parsed.viewport);
            if (nextUrl) client.url = nextUrl;
            if (nextVp) client.viewport = nextVp;
            client.lastSeenAt = Date.now();
          }
        } catch {
          /* ignore */
        }
      },
      close: (code = 1000, reason = "") => {
        if (!open) return;
        open = false;
        this.detachStreamClient(client, "WS", code, Buffer.from(reason, "utf8"));
        for (const fn of closeListeners) fn(code, reason);
      },
      onMessage: (fn) => {
        msgListeners.push(fn);
        while (bufferedFrames.length > 0) fn(bufferedFrames.shift()!);
      },
      onClose: (fn) => {
        closeListeners.push(fn);
      },
    };
  }

  private resolveDeviceTarget(
    query: string,
  ):
    | { ok: true; clientId: string }
    | { ok: false; error: { code: string; message: string; detail?: unknown } } {
    const connected = [...this.clients.values()];
    if (connected.length === 0) {
      return {
        ok: false,
        error: { code: "NO_ACTIVE_TAB", message: "No DevTailor device is currently connected" },
      };
    }

    const pickPreferred = (matches: StreamClient[]): StreamClient => {
      const active = matches.find((c) => c.id === this.router.activeClientId);
      if (active) return active;
      return matches.sort((a, b) => b.lastSeenAt - a.lastSeenAt)[0]!;
    };

    const exactClient = this.clients.get(query);
    if (exactClient) return { ok: true, clientId: exactClient.id };

    const byDeviceId = connected.filter((c) => c.deviceId === query);
    if (byDeviceId.length > 0) return { ok: true, clientId: pickPreferred(byDeviceId).id };

    const lower = query.toLowerCase();
    const byLabel = connected.filter(
      (c) =>
        (c.deviceLabel && c.deviceLabel.toLowerCase().includes(lower)) ||
        (c.platform && c.platform.toLowerCase().includes(lower)) ||
        c.rawTabId.toLowerCase() === lower,
    );
    if (byLabel.length > 0) {
      const distinctDeviceIds = new Set(byLabel.map((c) => c.deviceId || c.id));
      if (distinctDeviceIds.size > 1) {
        return {
          ok: false,
          error: {
            code: "AMBIGUOUS_DEVICE",
            message: `Multiple devices match "${query}". Specify an exact deviceId from list_devices.`,
            detail: {
              matches: byLabel.map((c) => ({
                clientId: c.id,
                deviceId: c.deviceId ?? null,
                deviceLabel: c.deviceLabel || c.rawTabId,
              })),
            },
          },
        };
      }
      return { ok: true, clientId: pickPreferred(byLabel).id };
    }

    return {
      ok: false,
      error: {
        code: "DEVICE_NOT_FOUND",
        message: `No connected DevTailor device matches "${query}".`,
        detail: this.listConnectedDevices(),
      },
    };
  }

  private dispatchBrowserAction(
    action: BrowserActionName,
    params: Record<string, unknown>,
    requestId: string,
    targetClientId?: string,
  ): Promise<BrowserActionResult> {
    if (action === "list_devices") {
      return Promise.resolve({ requestId, ok: true, result: this.listConnectedDevices() });
    }
    if (isLocalElementAction(action)) {
      return Promise.resolve(runLocalElementAction(this.store, action, params, requestId));
    }
    let forwardParams = params;
    if ("device" in params) {
      const { device: _omitted, ...rest } = params;
      forwardParams = rest;
    }
    return this.router.run(action, forwardParams, requestId, targetClientId);
  }

  private toolStatusTargets(explicitTarget?: string): string[] {
    if (explicitTarget && this.clients.has(explicitTarget)) return [explicitTarget];
    const active = this.router.activeClientId;
    if (active) return [active];
    return [...this.clients.keys()];
  }

  private emitToolStatus(
    ev: {
      toolName: BrowserActionName;
      requestId: string;
      toolStatus: ToolStatusValue;
      errorCode?: string;
      durationMs?: number;
    },
    explicitTarget?: string,
  ): void {
    try {
      const targets = this.toolStatusTargets(explicitTarget);
      for (const clientId of targets) {
        try {
          const client = this.clients.get(clientId);
          const payload: Record<string, unknown> = {
            type: "tool_status",
            tabId: client?.rawTabId ?? clientId,
            toolName: ev.toolName,
            requestId: ev.requestId,
            toolStatus: ev.toolStatus,
          };
          if (ev.errorCode !== undefined) payload.errorCode = ev.errorCode;
          if (ev.durationMs !== undefined) payload.durationMs = ev.durationMs;
          this.sendRuntimeEvent(clientId, payload);
        } catch (err) {
          this.log(
            `[tool_status] emit failed for ${clientId} (${ev.toolName} ${ev.toolStatus}): ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } catch (err) {
      this.log(
        `[tool_status] emit failed (${ev.toolName} ${ev.toolStatus}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** `stream` / `tool_status` / `error` frames always carry `sessionId` + `activeSessionId`. */
  private sendRuntimeEvent(clientId: string, msg: Record<string, unknown>): void {
    const client = this.clients.get(clientId);
    const fallbackSessionId = client?.botId ? `bot:${client.botId}` : "unpaired";
    const sessionId = (typeof msg.sessionId === "string" && msg.sessionId) || fallbackSessionId;
    const activeSessionId = (typeof msg.activeSessionId === "string" && msg.activeSessionId) || sessionId;
    this.send(clientId, { ...msg, sessionId, activeSessionId });
  }

  // ── HTTP Routing ─────────────────────────────────────────────────────────

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url || "/", `http://127.0.0.1:${this.port}`);
    const guard = guardRequest(req, url.pathname, this.port, this.allowLan);
    if (!guard.allowed) {
      this.log(formatDenyLog(req, url.pathname, guard.reason));
      res.writeHead(guard.status, { "Content-Type": "application/json", Vary: "Origin" });
      res.end(JSON.stringify({ error: "Forbidden", reason: guard.reason }));
      req.resume();
      return;
    }
    if (guard.origin) this.allowedOrigins.set(res, guard.origin);

    res.setHeader("Vary", "Origin");
    const origin = this.allowedOrigins.get(res);
    if (origin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, X-DevTailor-Client, X-DevTailor-Project, X-DevTailor-Token",
      );
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const route = `${req.method} ${url.pathname}`;
    switch (route) {
      case "POST /pair":
        return this.handlePair(req, res);
      case "GET /events":
        return this.handleEvents(req, res, url);
      case "POST /review":
        return this.handleReview(req, res, url);
      case "POST /cancel":
        this.sendJson(res, 410, {
          ok: false,
          error: "gone",
          code: "gone",
          message: "DevTailor 不提供停止控制，请在 Hub Web 端停止 Bot。",
        });
        return;
      case "POST /activate":
        return this.handleActivate(req, res, url);
      case "POST /browser-action-result":
        return this.handleBrowserActionResult(req, res);
      case "GET /health":
        return this.handleHealth(url, req, res, guard.trusted);
      case "GET /sessions/active":
        return this.handleActiveSession(url, req, res);
      case "POST /new-session":
      case "POST /sessions/delete":
        this.sendJson(res, 410, {
          ok: false,
          error: "gone",
          code: "gone",
          message: "DevTailor 不维护独立会话历史，历史由 Hub Bot 统一管理。",
        });
        return;
      case "GET /sessions":
        this.sendJson(res, 410, {
          ok: false,
          error: "gone",
          code: "gone",
          message: "DevTailor 不维护独立会话列表，历史由 Hub Bot 统一管理。",
        });
        return;
      case "POST /sessions/load":
        this.sendJson(res, 410, { ok: false, error: "Session loading has been removed" });
        return;
      default: {
        const exact = this.extraRoutes.get(route);
        const matched = exact
          ? { handler: exact, params: {} as Record<string, string> }
          : this.matchPatternRoute(req.method || "", url.pathname);
        if (matched) {
          await matched.handler({
            req,
            res,
            url,
            trusted: guard.trusted,
            params: matched.params,
            readJson: (max) => this.readJson(req, max),
            sendJson: (status, body) => this.sendJson(res, status, body),
            store: this.store,
            log: this.log,
          });
          return;
        }
        this.sendJson(res, 404, { error: "Not found" });
      }
    }
  }

  private handleHealth(url: URL, req: IncomingMessage, res: ServerResponse, trusted: boolean): void {
    if (!trusted) {
      this.sendJson(res, 200, { ok: true, protocolVersion: DEVTAILOR_PROTOCOL_VERSION });
      return;
    }
    const rawToken = this.extractBotToken(req, url);
    const pairedBot = rawToken ? (this.options.verifyBotToken?.(rawToken) ?? null) : null;
    const activeSessionId = pairedBot ? `bot:${pairedBot.botId}` : "unpaired";
    this.sendJson(res, 200, {
      ok: true,
      protocolVersion: DEVTAILOR_PROTOCOL_VERSION,
      hubInstanceId: this.instanceId,
      activeClientId: this.publicActiveClientIdFor(pairedBot?.tokenId),
      activeDeviceId: this.activeDeviceId(),
      activeSessionId,
      ...(pairedBot ? { botId: pairedBot.botId, botName: pairedBot.botName ?? pairedBot.botId } : {}),
    });
  }

  /** SSE `GET /events` stream (paired via `botToken` just like `/ws`). */
  private handleEvents(req: IncomingMessage, res: ServerResponse, url: URL): void {
    const rawTabId = url.searchParams.get("clientId") || "default";
    const token = this.extractBotToken(req, url);
    const pairedBot = token ? (this.options.verifyBotToken?.(token) ?? null) : null;
    if (this.options.verifyBotToken && !pairedBot) {
      const code = token ? "bot_token_invalid" : "bot_not_paired";
      this.log(`[SSE] Rejected unpaired/invalid token connection for ${rawTabId}`);
      this.sendJson(res, 401, { ok: false, error: code, code });
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    });

    const clientId = this.resolveClientKey(rawTabId, pairedBot?.tokenId);
    const deviceLabel = pairedBot?.label || undefined;
    const rawPlatform = (url.searchParams.get("platform") || "").trim().slice(0, 24);
    const platform = /^[A-Za-z0-9 _.-]+$/.test(rawPlatform) ? rawPlatform : undefined;
    const initialUrl = this.sanitizeUrlMeta(url.searchParams.get("url"));
    const initialViewport = this.normalizeViewport(url.searchParams.get("viewport"));

    const client: StreamClient = {
      id: clientId,
      rawTabId,
      botId: pairedBot?.botId,
      deviceId: pairedBot?.tokenId,
      deviceLabel,
      ...(platform ? { platform } : {}),
      ...(initialUrl ? { url: initialUrl } : {}),
      ...(initialViewport ? { viewport: initialViewport } : {}),
      connectedAt: new Date().toISOString(),
      lastSeenAt: Date.now(),
      sendJson: (msg) => {
        if (res.writableEnded || res.destroyed) return false;
        try {
          res.write(`data: ${JSON.stringify(msg)}\n\n`);
          return true;
        } catch {
          return false;
        }
      },
      close: () => {
        try {
          if (!res.writableEnded) res.end();
        } catch {
          /* ignore */
        }
      },
    };

    this.attachStreamClient(client, pairedBot, "SSE", () => {
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.write(`: ping ${Date.now()}\n\n`);
        } catch {
          /* close handler cleans up */
        }
      }
    });

    const cleanup = () => this.detachStreamClient(client, "SSE");
    req.on("close", cleanup);
    res.on("close", cleanup);
  }

  /** WebSocket `WS /ws` stream (paired via `botToken`). */
  private handleWsUpgrade(
    wss: WebSocketServer,
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): void {
    const url = new URL(req.url || "/", `http://127.0.0.1:${this.port}`);
    if (url.pathname !== "/ws") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const guard = guardRequest(req, url.pathname, this.port, this.allowLan);
    if (!guard.allowed) {
      this.log(formatDenyLog(req, url.pathname, guard.reason));
      socket.write(`HTTP/1.1 ${guard.status} Forbidden\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }

    const rawTabId = url.searchParams.get("clientId") || "default";
    const wsToken = this.extractBotToken(req, url);
    const wsPairedBot = wsToken ? (this.options.verifyBotToken?.(wsToken) ?? null) : null;
    if (this.options.verifyBotToken && !wsPairedBot) {
      this.log(`[WS] Rejected unpaired/invalid token connection for ${rawTabId}`);
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const clientId = this.resolveClientKey(rawTabId, wsPairedBot?.tokenId);
    const deviceLabel = wsPairedBot?.label || undefined;
    const rawPlatform = (url.searchParams.get("platform") || "").trim().slice(0, 24);
    const platform = /^[A-Za-z0-9 _.-]+$/.test(rawPlatform) ? rawPlatform : undefined;
    const initialUrl = this.sanitizeUrlMeta(url.searchParams.get("url"));
    const initialViewport = this.normalizeViewport(url.searchParams.get("viewport"));

    wss.handleUpgrade(req, socket, head, (ws) => {
      const client: StreamClient = {
        id: clientId,
        rawTabId,
        botId: wsPairedBot?.botId,
        deviceId: wsPairedBot?.tokenId,
        deviceLabel,
        ...(platform ? { platform } : {}),
        ...(initialUrl ? { url: initialUrl } : {}),
        ...(initialViewport ? { viewport: initialViewport } : {}),
        connectedAt: new Date().toISOString(),
        lastSeenAt: Date.now(),
        sendJson: (msg) => {
          if (ws.readyState !== 1) return false;
          try {
            ws.send(JSON.stringify(msg));
            return true;
          } catch {
            return false;
          }
        },
        close: (code?: number, reason?: string) => {
          try {
            if (typeof code === "number" && ws.readyState === 1) {
              ws.close(code, reason || "");
              return;
            }
            ws.terminate();
          } catch {
            try {
              ws.terminate();
            } catch {
              /* ignore */
            }
          }
        },
      };

      this.attachStreamClient(client, wsPairedBot, "WS", () => {
        if (ws.readyState !== 1) return;
        try {
          ws.ping();
          ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
        } catch {
          /* close event cleans up */
        }
      });

      ws.on("message", (raw: unknown) => {
        try {
          const text =
            typeof raw === "string" ? raw : Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
          const parsed = JSON.parse(text) as { type?: string; url?: unknown; viewport?: unknown };
          if (parsed.type === "ping") {
            client.sendJson({ type: "pong", ts: Date.now() });
          } else if (parsed.type === "tab_meta") {
            const nextUrl = this.sanitizeUrlMeta(parsed.url);
            const nextVp = this.normalizeViewport(parsed.viewport);
            if (nextUrl) client.url = nextUrl;
            if (nextVp) client.viewport = nextVp;
            client.lastSeenAt = Date.now();
          }
        } catch {
          /* ignore malformed client frames */
        }
      });

      ws.on("close", (code: number, reason: Buffer) => this.detachStreamClient(client, "WS", code, reason));
      ws.on("error", () => this.detachStreamClient(client, "WS"));
    });
  }

  private attachStreamClient(
    client: StreamClient,
    pairedBot: PairedBotIdentity | null,
    transport: "WS" | "SSE",
    onHeartbeat: () => void,
  ): void {
    const previous = this.clients.get(client.id);
    // Register BEFORE closing the previous socket so its close handler sees a new owner
    // and never triggers false disconnect cleanup.
    this.clients.set(client.id, client);
    if (previous) {
      if (previous.heartbeat) clearInterval(previous.heartbeat);
      previous.close(WS_CLOSE_REPLACED, "replaced");
    }
    this.log(
      `[${transport}] Client connected: ${client.id}${client.deviceLabel ? ` (${client.deviceLabel})` : ""}${previous ? " (replaced previous)" : ""}`,
    );

    const activeSessionId = pairedBot ? `bot:${pairedBot.botId}` : "unpaired";
    const activeSessionTitle = pairedBot?.botName ?? null;
    this.send(client.id, {
      type: "connected",
      tabId: client.rawTabId,
      clientId: client.rawTabId,
      ...(pairedBot?.tokenId ? { deviceId: pairedBot.tokenId } : {}),
      ...(client.deviceLabel ? { deviceLabel: client.deviceLabel } : {}),
      activeClientId: this.publicActiveClientIdFor(pairedBot?.tokenId),
      activeDeviceId: this.activeDeviceId(),
      isActiveClient: this.router.activeClientId === client.id,
      hubInstanceId: this.instanceId,
      activeSessionId,
      activeSessionTitle,
    });

    client.heartbeat = setInterval(onHeartbeat, CLIENT_HEARTBEAT_MS);
    client.heartbeat.unref?.();
  }

  private detachStreamClient(
    client: StreamClient,
    transport: "WS" | "SSE",
    code?: number,
    reason?: Buffer,
  ): void {
    if (client.heartbeat) {
      clearInterval(client.heartbeat);
      client.heartbeat = undefined;
    }
    if (this.clients.get(client.id) !== client) return;
    this.clients.delete(client.id);
    this.broadcastActiveClient();
    const reasonStr = reason && reason.length > 0 ? ` reason=${reason.toString("utf8")}` : "";
    const codeStr = typeof code === "number" ? ` (code=${code}${reasonStr})` : "";
    this.log(`[${transport}] Client disconnected: ${client.id}${codeStr}`);
    this.scheduleActiveClientRelease(client.id);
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
      this.log(`[Stream] Active client released after disconnect: ${clientId}`);
    }, this.graceMs);
    timer.unref();
    this.releaseTimers.add(timer);
  }

  private async handleActivate(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    try {
      const msg = (await this.readJson(req)) as {
        clientId?: string;
        tabId?: string;
        url?: unknown;
        viewport?: unknown;
      };
      const rawClientId = msg.clientId || msg.tabId || "default";
      const rawToken = this.extractBotToken(req, url);
      const pairedBot = rawToken ? (this.options.verifyBotToken?.(rawToken) ?? null) : null;
      if (this.options.verifyBotToken && !pairedBot) {
        const code = rawToken ? "bot_token_invalid" : "bot_not_paired";
        this.sendJson(res, 401, { ok: false, error: code, code });
        return;
      }
      const clientId = this.resolveClientKey(rawClientId, pairedBot?.tokenId);
      const client = this.clients.get(clientId);
      if (!client) {
        this.sendJson(res, 409, { ok: false, error: "SSE client is not connected" });
        return;
      }
      const nextUrl = this.sanitizeUrlMeta(msg.url);
      const nextVp = this.normalizeViewport(msg.viewport);
      if (nextUrl) client.url = nextUrl;
      if (nextVp) client.viewport = nextVp;
      client.lastSeenAt = Date.now();
      this.router.activate(clientId);
      this.broadcastActiveClient();
      this.sendJson(res, 200, {
        ok: true,
        activeClientId: client.rawTabId,
        scopedClientId: clientId,
        deviceId: client.deviceId ?? null,
      });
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

  private reviewContent(
    payload: Record<string, unknown>,
    turnId: string,
    clientId: string,
  ): ReturnType<typeof buildReviewContent> {
    return buildReviewContent(payload as ReviewPromptPayload, {
      turnId,
      imagesDir: this.imagesDir,
      designDocPaths: this.designDocPaths(),
      clientId,
    });
  }

  private async handleReview(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    try {
      const msg = (await this.readJson(req)) as {
        type?: string;
        clientId?: string;
        tabId?: string;
        payload?: Record<string, unknown>;
      };
      if (msg.type !== "review" || !msg.payload || typeof msg.payload !== "object" || Array.isArray(msg.payload)) {
        this.sendJson(res, 400, { error: "Missing review payload" });
        return;
      }

      const rawClientId = msg.clientId || msg.tabId || "default";
      const rawToken = this.extractBotToken(req, url);
      const pairedBot = rawToken ? (this.options.verifyBotToken?.(rawToken) ?? null) : null;

      // Strict per-Bot pairing: unpaired or invalid tokens ALWAYS return 401 (no legacy fallback).
      if (!pairedBot) {
        const code = rawToken ? "bot_token_invalid" : "bot_not_paired";
        const message = rawToken
          ? "当前 Bot 绑定已失效或被撤销，请重新生成对接码并绑定。"
          : "尚未绑定 Bot：请点击顶部「绑定 Bot」粘贴对接码后再发送。";
        this.sendJson(res, 401, { ok: false, error: code, code, message });
        return;
      }

      const clientId = this.resolveClientKey(rawClientId, pairedBot.tokenId);
      const client = this.clients.get(clientId);
      if (!client) {
        this.sendJson(res, 409, { error: "SSE client is not connected" });
        return;
      }
      if (!this.options.onBotReview) {
        this.sendJson(res, 503, { ok: false, error: "bot_review_not_configured", code: "bot_review_not_configured" });
        return;
      }

      client.lastSeenAt = Date.now();
      const reviewUrl = this.sanitizeUrlMeta(msg.payload.pageUrl);
      if (reviewUrl) client.url = reviewUrl;
      if (this.router.activeClientId !== clientId) {
        this.router.activate(clientId);
        this.broadcastActiveClient();
      }

      const botSessionId = `bot:${pairedBot.botId}`;
      const turnId = randomUUID().replace(/-/g, "").slice(0, 12);
      const { content: rawContent, referencesAccepted } = await this.reviewContent(msg.payload, turnId, clientId);
      const baseLabel = pairedBot.label || client.deviceLabel || "Chrome DevTailor";
      const displayDevice =
        client.platform && !baseLabel.toLowerCase().includes(client.platform.toLowerCase())
          ? `${client.platform} · ${baseLabel}`
          : baseLabel;
      const deviceHeader = `## Source Device\n${displayDevice} (${pairedBot.tokenId})\n\n`;
      const content = `${deviceHeader}${rawContent}`;

      const rawPayload = msg.payload;
      const displayText =
        typeof rawPayload.intent === "string"
          ? rawPayload.intent.trim()
          : typeof rawPayload.userIntent === "string"
            ? rawPayload.userIntent.trim()
            : typeof rawPayload.text === "string"
              ? rawPayload.text.trim()
              : "";
      const pageUrl = typeof rawPayload.pageUrl === "string" ? rawPayload.pageUrl.trim() : "";
      const rawItems = Array.isArray(rawPayload.items) ? rawPayload.items : [];
      const marks = rawItems
        .filter((it): it is Record<string, unknown> => Boolean(it && typeof it === "object"))
        .map((it, idx) => ({
          index: typeof it.index === "number" ? it.index : idx + 1,
          selector: typeof it.selector === "string" ? it.selector : "",
          ...(typeof it.text === "string" && it.text.trim() ? { desc: it.text.trim().slice(0, 120) } : {}),
          ...(typeof it.annotation === "string" && it.annotation.trim()
            ? { annotation: it.annotation.trim() }
            : {}),
        }))
        .filter((mk) => Boolean(mk.selector || mk.desc || mk.annotation));
      const rawRefs = Array.isArray(rawPayload.references) ? rawPayload.references : [];
      const references = rawRefs
        .filter((rf): rf is Record<string, unknown> => Boolean(rf && typeof rf === "object"))
        .map((rf) => ({
          ...(typeof rf.url === "string" && rf.url.trim() ? { url: rf.url.trim() } : {}),
          ...(typeof rf.title === "string" && rf.title.trim() ? { title: rf.title.trim() } : {}),
          ...(typeof rf.selector === "string" && rf.selector.trim() ? { selector: rf.selector.trim() } : {}),
          ...(typeof rf.note === "string" && rf.note.trim() ? { note: rf.note.trim() } : {}),
        }))
        .filter((rf) => Boolean(rf.selector || rf.note || rf.url));
      const imageCount = Array.isArray(rawPayload.screenshots)
        ? rawPayload.screenshots.length
        : rawPayload.screenshot
          ? 1
          : 0;
      const context: BotMessageContext | undefined =
        pageUrl || marks.length > 0 || references.length > 0 || imageCount > 0
          ? {
              ...(pageUrl ? { pageUrl } : {}),
              ...(marks.length > 0 ? { marks } : {}),
              ...(references.length > 0 ? { references } : {}),
              ...(imageCount > 0 ? { imageCount } : {}),
            }
          : undefined;

      this.sendJson(res, 202, {
        ok: true,
        turnId,
        sessionId: botSessionId,
        referencesAccepted,
        botId: pairedBot.botId,
      });

      void this.options
        .onBotReview({
          botId: pairedBot.botId,
          turnId,
          clientId,
          sessionId: botSessionId,
          content,
          displayText,
          context,
          onToolStatus: (toolStatus) => {
            this.sendRuntimeEvent(clientId, {
              type: "tool_status",
              tabId: client.rawTabId,
              sessionId: botSessionId,
              activeSessionId: botSessionId,
              toolStatus,
            });
          },
          replySink: (replyText, messageId) => {
            const trimmed = replyText?.trim();
            if (!trimmed) return;
            const liveMessage = {
              id: messageId || `dt-a-${turnId}-${Date.now().toString(36)}`,
              role: "assistant",
              type: "text",
              content: trimmed,
              timestamp: Date.now(),
            };
            const targets = new Set<string>([clientId]);
            for (const [cid, c] of this.clients.entries()) {
              if (c.botId === pairedBot.botId) targets.add(cid);
            }
            for (const targetId of targets) {
              this.sendRuntimeEvent(targetId, {
                type: "stream",
                tabId: this.clients.get(targetId)?.rawTabId ?? targetId,
                turnId,
                sessionId: botSessionId,
                activeSessionId: botSessionId,
                delta: trimmed,
                appendAssistantDelta: true,
                displayMessage: liveMessage,
              });
            }
          },
        })
        .catch((err) => {
          this.log(`onBotReview failed (${pairedBot.botId}): ${err instanceof Error ? err.message : String(err)}`);
          this.sendRuntimeEvent(clientId, {
            type: "error",
            turnId,
            sessionId: botSessionId,
            activeSessionId: botSessionId,
            message: `Bot 执行失败: ${err instanceof Error ? err.message : String(err)}`,
          });
        });
    } catch (err) {
      this.sendBodyError(res, err, "Invalid request body");
    }
  }

  private extractBotToken(req: IncomingMessage, url: URL): string {
    const headerVal = req.headers[DEVTAILOR_TOKEN_HEADER];
    if (typeof headerVal === "string" && headerVal.trim()) return headerVal.trim();
    return (url.searchParams.get("token") || "").trim();
  }

  private async handlePair(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.options.exchangePairCode) {
      this.sendJson(res, 501, { ok: false, error: "pairing_not_enabled" });
      return;
    }
    const ip = req.socket.remoteAddress || "local";
    const now = Date.now();
    const recent = (this.pairAttempts.get(ip) ?? []).filter((ts) => now - ts < 60_000);
    if (recent.length >= 10) {
      this.sendJson(res, 429, {
        ok: false,
        error: "too_many_attempts",
        message: "尝试过于频繁，请 1 分钟后再试",
      });
      return;
    }
    recent.push(now);
    this.pairAttempts.set(ip, recent);

    try {
      const body = (await this.readJson(req)) as { code?: string; deviceLabel?: string };
      const code = typeof body.code === "string" ? body.code.trim() : "";
      if (!code) {
        this.sendJson(res, 400, { ok: false, error: "missing_code" });
        return;
      }
      const exchanged = this.options.exchangePairCode(code, body.deviceLabel);
      if (!exchanged) {
        this.sendJson(res, 401, {
          ok: false,
          error: "invalid_or_expired_code",
          message: "对接码无效或已过期",
        });
        return;
      }
      this.sendJson(res, 200, { ok: true, ...exchanged });
    } catch (err) {
      this.sendBodyError(res, err, "Invalid pair request");
    }
  }

  private handleActiveSession(url: URL, req: IncomingMessage, res: ServerResponse): void {
    const rawToken = this.extractBotToken(req, url);
    const pairedBot = rawToken ? (this.options.verifyBotToken?.(rawToken) ?? null) : null;
    if (!pairedBot || !this.options.getBotHistory) {
      this.sendJson(res, 200, {
        ok: true,
        source: "hub_bot",
        session: { id: "unpaired", sessionId: "unpaired", title: "未绑定 Bot", messageCount: 0 },
        messages: [],
        activeSessionId: "unpaired",
      });
      return;
    }
    const limitRaw = Number(url.searchParams.get("limit"));
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 500) : 200;
    const history = this.options.getBotHistory(pairedBot.botId, limit);
    const botSessionId = `bot:${pairedBot.botId}`;
    this.sendJson(res, 200, {
      ok: true,
      source: "hub_bot",
      session: {
        id: botSessionId,
        sessionId: botSessionId,
        title: history.botName || pairedBot.botName || pairedBot.botId,
        messageCount: history.messages.length,
      },
      messages: history.messages,
      activeSessionId: botSessionId,
    });
  }

  // ── Helpers ──────────────────────────────────────────────────────────────

  /**
   * Scope a browser-supplied `clientId` (only unique per Chrome profile) by the
   * server-verified `tokenId` so multi-device browsers never collide.
   */
  private resolveClientKey(rawClientId: string, tokenId?: string): string {
    const stripped = (rawClientId || "default").replace(/^(?:dev-[a-f0-9]+:)+/i, "") || "default";
    if (!tokenId) return stripped;
    return `${tokenId}:${stripped}`;
  }

  private activeDeviceId(): string | null {
    const active = this.router.activeClientId;
    if (!active) return null;
    return this.clients.get(active)?.deviceId ?? null;
  }

  private publicActiveClientIdFor(viewerDeviceId?: string): string | null {
    const activeId = this.router.activeClientId;
    if (!activeId) return null;
    const activeClient = this.clients.get(activeId);
    if (!activeClient) return activeId;
    if (viewerDeviceId) {
      return activeClient.deviceId === viewerDeviceId ? activeClient.rawTabId : null;
    }
    return activeClient.rawTabId;
  }

  private sanitizeUrlMeta(raw: unknown): string | undefined {
    if (typeof raw !== "string") return undefined;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 512) return undefined;
    return trimmed;
  }

  private normalizeViewport(raw: unknown): DeviceViewport | undefined {
    if (typeof raw === "string") {
      const m = /^(\d{2,5})x(\d{2,5})(?:@(\d+(?:\.\d+)?))?$/.exec(raw.trim());
      if (!m) return undefined;
      const width = Number(m[1]);
      const height = Number(m[2]);
      const dpr = m[3] ? Number(m[3]) : undefined;
      if (width > 0 && height > 0) return dpr && dpr > 0 ? { width, height, dpr } : { width, height };
      return undefined;
    }
    if (raw && typeof raw === "object") {
      const o = raw as Record<string, unknown>;
      const width = Number(o.width);
      const height = Number(o.height);
      const dpr = o.dpr !== undefined ? Number(o.dpr) : undefined;
      if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
        return dpr && Number.isFinite(dpr) && dpr > 0
          ? { width: Math.round(width), height: Math.round(height), dpr }
          : { width: Math.round(width), height: Math.round(height) };
      }
    }
    return undefined;
  }

  private broadcastActiveClient(): void {
    const activeClientId = this.router.activeClientId;
    const activeDeviceId = this.activeDeviceId();
    for (const [clientId, client] of this.clients.entries()) {
      this.send(clientId, {
        type: "active_client",
        tabId: client.rawTabId,
        clientId: client.rawTabId,
        activeClientId: this.publicActiveClientIdFor(client.deviceId),
        activeDeviceId,
        isActiveClient: activeClientId === clientId,
      });
    }
  }

  private send(clientId: string, msg: Record<string, unknown>): boolean {
    const client = this.clients.get(clientId);
    if (!client) return false;
    return client.sendJson(msg);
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
