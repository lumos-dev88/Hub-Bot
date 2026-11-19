/**
 * DevTailor HTTP/SSE server (loopback only), ported from devtailor-bridge
 * `ws-server.ts` — guard, /events, /activate, /health, /browser-action-result,
 * /review, /cancel and the session routes, plus the routes other modules mount
 * through `registerRoute` (/element-targets, /design-docs). See DEVTAILOR.md.
 *
 * `/review` content is the full `buildPrompt` text plus the `## Screenshots`
 * list (`review-content.ts`, which also writes the screenshots) and the enabled
 * `DESIGN.md` paths of the review's project (`design-docs.ts`, mounted by
 * `plugin.ts`).
 *
 * Logging goes through the injected `log` (hub.log → hub.log file). Nothing here
 * may write to stdout.
 */

import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";

import { SessionStore } from "../../devtailor-store/session-store.js";
import type { StoredMessage } from "../../devtailor-store/session-store.js";
import { BrowserActionRouter } from "./browser-action-router.js";
import type { BrowserActionName, BrowserActionResult } from "./browser-action-types.js";
import { ApprovalRouter } from "./approval-router.js";
import type { ApprovalEvent } from "./approval-router.js";
import { QuestionRouter } from "./question-router.js";
import type { QuestionAnswerInput, QuestionEvent, QuestionRequestPayload } from "./question-router.js";
import { formatDenyLog, guardRequest } from "./guard.js";
import { isLocalElementAction, runLocalElementAction } from "./element-local.js";
import { DisplaySessions } from "./sessions.js";
import type { ReviewPayloadLike } from "./sessions.js";
import { imagesDir as defaultImagesDir } from "./images.js";
import { buildReviewContent } from "./review-content.js";
import type { ReviewPromptPayload } from "./prompt-builder.js";
import type { DesignDocs } from "./design-docs.js";

/** Bumped when the extension <-> hub HTTP/SSE contract changes incompatibly. */
export const DEVTAILOR_PROTOCOL_VERSION = 1;
export const DEFAULT_DEVTAILOR_PORT = 34781;
export const ACTIVE_CLIENT_GRACE_MS = 3000;
/** Project the extension belongs to; the unified project source of every route (lower-case name). */
export const DEVTAILOR_PROJECT_HEADER = "x-devtailor-project";
/** No `final` within this window -> error and the turn ends (DEVTAILOR_REPLY_TIMEOUT_MS overrides). */
export const DEFAULT_REPLY_TIMEOUT_MS = 10 * 60 * 1000;
/** Notification written but no reply / tool call within this window -> one transient hint per process. */
export const DEFAULT_NOTICE_DELAY_MS = 30 * 1000;
/** Sidebar approval / question card lifetime without an answer (same constant as the Bridge). */
export const APPROVAL_TIMEOUT_MS = 300_000;
export const QUESTION_TIMEOUT_MS = 300_000;
export const REPLY_TIMEOUT_MESSAGE =
  "Claude 长时间没有回复，请检查终端里的 Claude Code 会话是否仍在运行/是否在等待你确认权限";
export const WAIT_NOTICE_TEXT =
  "⏳ 已发送给 Claude Code，等待响应…（若终端里没有反应，请确认是否用 --dangerously-load-development-channels 启动）";
export const NO_INSTANCE_MESSAGE =
  "没有在线的 Claude Code 实例：请先在目标项目目录里用 scripts/claude-devtailor.sh 启动 Claude Code 并连上 Hub";
const MAX_BODY_BYTES = 12 * 1024 * 1024;
/** Maximum queued (waiting) reviews per client; beyond this /review answers 429. */
const MAX_REVIEW_QUEUE_DEPTH = 10;

/** Review handed to the Hub (becomes an InboundMessage in plugin.ts). Emitted when the turn starts. */
export interface DevTailorReview {
  turnId: string;
  clientId: string;
  projectId: string;
  sessionId: string;
  pageUrl: string;
  /** Full prompt text + `## Screenshots` list (see `review-content.ts`). */
  content: string;
  /** Notification meta of `review-content.ts` (kind / turn_id / page_url / client_id / image keys). */
  meta: Record<string, string>;
}

export interface DevTailorServerOptions {
  /** 0 = random free port (tests). Default 34781 (the extension hardcodes it). */
  port?: number;
  log?: (msg: string) => void;
  /** Session store. Omitted -> private in-memory store (closed on stop). */
  store?: SessionStore;
  /** Is a Claude instance online to receive the review? Default: always true. */
  /** `projectId` is the review's project ('' = unspecified -> fallback rules). */
  hasOnlineInstance?: (projectId?: string) => boolean;
  /** Projects of online Claude instances (trusted /health `projects`). */
  listProjects?: () => Array<{ projectId: string; projectName: string }>;
  /**
   * Fallback project of the project channel: the only devtailor-subscribed instance's project,
   * several -> the most recently active one's, none -> `""`. Used when a request carries no
   * projectId (and for /health's top-level projectId/projectName).
   */
  fallbackProject?: () => { projectId?: string; projectName?: string };
  /** Project used when a request carries none. Defaults to `fallbackProject().projectId`. */
  defaultProjectId?: () => string;
  onReview?: (review: DevTailorReview) => void;
  /** Called after /cancel ended an in-flight turn (plugin pushes kind=cancel to Claude). */
  onCancel?: (cancel: { turnId: string; clientId: string; projectId: string }) => void;
  /**
   * Directory the review screenshots are written to (files: `<turnId>-<n>.<ext>`).
   * Default: `imagesDir()` of `images.ts` (`<FORGE_HUB_DIR>/devtailor/images`); the plugin
   * passes `<dataDir>/images`, the same convention.
   */
  imagesDir?: string;
  /**
   * Design-spec library the prompt builder asks for the review's enabled DESIGN.md paths.
   * `plugin.ts` mounts it with `mountDesignDocs` and hands the instance over through
   * `setDesignDocs`; without one the prompt has no `## Design Spec` section.
   */
  designDocs?: DesignDocs | null;
  /** SSE disconnect grace before the active tab is released. Default 3000ms. */
  activeClientGraceMs?: number;
  browserActionTimeoutMs?: number;
  replyTimeoutMs?: number;
  noticeDelayMs?: number;
  /** Sidebar approval card timeout (no decision -> deny). Default 300_000, same as the Bridge. */
  approvalTimeoutMs?: number;
  /** Question card timeout (no answer -> dismissed). Default 300_000, same as the Bridge. */
  questionTimeoutMs?: number;
  /**
   * A sidebar approval was answered: relay `allow`/`deny` back to the hub-client instance that
   * raised the permission request (plugin.ts -> hub-server's instance bus). Never called for a
   * timeout / cancelled / stopped approval (the terminal dialog stays in charge then).
   */
  onPermissionVerdict?: (verdict: { requestId: string; behavior: "allow" | "deny"; projectId: string }) => void;
}

/** Context handed to routes registered through `registerRoute` (extension point, e.g. /element-targets). */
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
  /** Store shared with the session routes (project-scoped via `projectId`). */
  store: SessionStore;
  log: (msg: string) => void;
}
export type DevTailorRouteHandler = (ctx: DevTailorRouteContext) => void | Promise<void>;

interface SseClient {
  id: string;
  res: ServerResponse;
}

/** Which SSE clients a sidebar card event may reach (no global broadcast, ever). */
interface CardScope {
  /** Project of the request; only that project's clients see the pending/resolved events. */
  projectId: string;
  /** Client that received `approval_request` / `question_request` (the card's owner). */
  clientId: string | null;
}

interface PendingReview {
  turnId: string;
  payload: ReviewPayloadLike & { pageUrl?: unknown };
  projectId: string;
  sessionId: string;
  /** Notification text built at enqueue time (full prompt + screenshots + design spec). */
  content: string;
  /** Notification meta of `review-content.ts`, passed to the Hub unchanged. */
  meta: Record<string, string>;
}

interface Turn {
  turnId: string;
  clientId: string;
  projectId: string;
  sessionId: string;
  createdAt: number;
  /** Tail of the last streamed segment (null before the first reply); drives paragraph separators. */
  tail: string | null;
  /** Assistant message accumulating this turn's reply (created on the first text). */
  assistant: StoredMessage | null;
  timeoutTimer: ReturnType<typeof setTimeout> | null;
  noticeTimer: ReturnType<typeof setTimeout> | null;
}

export type ReplyResult = { ok: true; turnId: string } | { ok: false; error: string };

/**
 * Value of the `tool_status` SSE event. `canceled` is the (unchanged) /cancel payload field;
 * `running` / `success` / `error` / `timeout` describe one browser tool call (start / end).
 */
export type ToolStatusValue = "running" | "success" | "error" | "timeout" | "canceled";

/** Separator so consecutive reply segments never glue into one line (appendAssistantDelta). */
export function segmentSeparator(prevTail: string | null): string {
  if (prevTail === null || prevTail === "") return "";
  if (prevTail.endsWith("\n\n")) return "";
  if (prevTail.endsWith("\n")) return "\n";
  return "\n\n";
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** First non-empty string among the candidates (projectId may come from query, body or payload). */
function pickProjectId(...candidates: unknown[]): string {
  for (const c of candidates) if (typeof c === "string" && c) return c;
  return "";
}

/** Value of the extension's project header (`X-DevTailor-Project`), '' when absent/malformed. */
function headerProjectId(req: IncomingMessage): string {
  const raw = req.headers[DEVTAILOR_PROJECT_HEADER];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === "string" ? value : "";
}

/** Body fields that may carry a project (top-level `projectId` and `payload.projectId`). */
function bodyProjectId(body: unknown): string {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "";
  const b = body as Record<string, unknown>;
  const payload = b.payload && typeof b.payload === "object" && !Array.isArray(b.payload)
    ? (b.payload as Record<string, unknown>)
    : {};
  return pickProjectId(b.projectId, payload.projectId);
}

class BodyError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export class DevTailorServer {
  readonly router: BrowserActionRouter;
  /** Sidebar approval cards (permission relay). See `approval-router.ts` / DEVTAILOR.md. */
  readonly approvals: ApprovalRouter;
  /** Sidebar question cards. Transport only — no production trigger yet (see DEVTAILOR.md). */
  readonly questions: QuestionRouter;
  readonly instanceId = randomUUID();
  readonly store: SessionStore;
  readonly sessions: DisplaySessions;
  private readonly ownsStore: boolean;
  private server: http.Server | null = null;
  private port: number;
  private clients = new Map<string, SseClient>();
  /** Started (notified) turns by id. At most one per client; queued reviews live in `queues`. */
  private turns = new Map<string, Turn>();
  private processing = new Map<string, Turn>();
  private queues = new Map<string, PendingReview[]>();
  /** Last project a client talked about (events carry that project's active session). */
  private clientProjects = new Map<string, string>();
  /** Design-spec library of /design-docs (set by the plugin after mountDesignDocs). */
  private designDocs: DesignDocs | null;
  /** Directory the review screenshots are written to (default: `imagesDir()`). */
  private readonly imagesDirOption: string | null;
  private extraRoutes = new Map<string, DevTailorRouteHandler>();
  /** Parameterized routes (`:name` segments), matched after exact routes. */
  private patternRoutes: Array<{ method: string; segments: string[]; handler: DevTailorRouteHandler }> = [];
  private noticeSent = false;
  private releaseTimers = new Set<ReturnType<typeof setTimeout>>();
  private allowedOrigins = new WeakMap<ServerResponse, string>();
  private readonly log: (msg: string) => void;
  private readonly graceMs: number;
  private readonly replyTimeoutMs: number;
  private readonly noticeDelayMs: number;
  private readonly hasOnlineInstance: (projectId?: string) => boolean;
  /**
   * Scope of every in-flight sidebar card: the project it belongs to (bounds `*_pending` /
   * `*_resolved` to that project's SSE clients and `/cancel`) and the client it was addressed to.
   */
  private readonly approvalCards = new Map<string, CardScope>();
  private readonly questionCards = new Map<string, CardScope>();
  /** Project of the card being created right now (set around `request()`, read by `noteCard`). */
  private cardProjectHint: string | null = null;
  /** Id of the card created by the last `request()` call (same mechanism, see `noteCard`). */
  private lastCardId: string | null = null;

  constructor(private readonly options: DevTailorServerOptions = {}) {
    this.port = options.port ?? DEFAULT_DEVTAILOR_PORT;
    this.log = options.log ?? (() => {});
    this.graceMs = options.activeClientGraceMs ?? ACTIVE_CLIENT_GRACE_MS;
    const envTimeout = Number(process.env.DEVTAILOR_REPLY_TIMEOUT_MS);
    this.replyTimeoutMs = options.replyTimeoutMs ?? (envTimeout > 0 ? envTimeout : DEFAULT_REPLY_TIMEOUT_MS);
    this.noticeDelayMs = options.noticeDelayMs ?? DEFAULT_NOTICE_DELAY_MS;
    this.hasOnlineInstance = options.hasOnlineInstance ?? (() => true);
    this.designDocs = options.designDocs ?? null;
    this.imagesDirOption = options.imagesDir ?? null;
    this.ownsStore = !options.store;
    this.store = options.store ?? new SessionStore(":memory:", { log: this.log });
    this.sessions = new DisplaySessions(this.store);
    this.router = new BrowserActionRouter(
      (clientId, event) => this.send(clientId, event as unknown as Record<string, unknown>),
      options.browserActionTimeoutMs ?? 15000,
      this.log,
    );
    // Sidebar cards. Never broadcast globally (DEVTAILOR.md「权限转发」): every event is scoped to
    // the project of the approval/question it belongs to, and no IM channel is ever touched.
    this.approvals = new ApprovalRouter(
      (clientId, event) => this.sendApproval(clientId, event),
      (event) => this.broadcastApproval(event),
      () => this.activeCardTarget(),
      options.approvalTimeoutMs ?? APPROVAL_TIMEOUT_MS,
    );
    this.questions = new QuestionRouter(
      (clientId, event) => this.sendQuestion(clientId, event),
      (event) => this.broadcastQuestion(event),
      () => this.activeCardTarget(),
      options.questionTimeoutMs ?? QUESTION_TIMEOUT_MS,
    );
  }

  get listeningPort(): number {
    return this.port;
  }

  /**
   * Extension point for other route groups (e.g. element-targets). `route` is "METHOD /path".
   * Registered routes run after the guard (so they are protected) and before the 404 fallback;
   * built-in routes cannot be overridden.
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

  private matchPatternRoute(method: string, pathname: string): { handler: DevTailorRouteHandler; params: Record<string, string> } | null {
    const parts = pathname.split("/");
    for (const r of this.patternRoutes) {
      if (r.method !== method || r.segments.length !== parts.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < parts.length && ok; i++) {
        const seg = r.segments[i];
        if (seg.startsWith(":")) {
          if (!parts[i]) ok = false;
          else params[seg.slice(1)] = parts[i];
        } else if (seg !== parts[i]) ok = false;
      }
      if (ok) return { handler: r.handler, params };
    }
    return null;
  }

  /** Project used for requests that carry none (fallback rule of the project channel). */
  defaultProjectId(): string {
    if (this.options.defaultProjectId) return this.options.defaultProjectId();
    return this.options.fallbackProject?.().projectId ?? "";
  }

  /**
   * Hand over the design-spec library once `mountDesignDocs` created it (`plugin.ts` does this
   * right after mounting the routes). `null` detaches it (plugin stop); the prompt then has no
   * `## Design Spec` section.
   */
  setDesignDocs(docs: DesignDocs | null): void {
    this.designDocs = docs;
  }

  /** Directory the review screenshots are written to (`<dataDir>/images` by convention). */
  get imagesDir(): string {
    return this.imagesDirOption ?? defaultImagesDir();
  }

  /** Enabled DESIGN.md paths of a project ([] when no design-spec library is mounted). */
  designDocPaths(projectId: string): string[] {
    try {
      return this.designDocs?.getEnabledDesignDocPaths(projectId) ?? [];
    } catch (err) {
      this.log(`design docs lookup failed: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  }

  /**
   * Project explicitly carried by the request: `body.projectId` > `body.payload.projectId` >
   * query `projectId` > header `X-DevTailor-Project`; `""` when the request carries none.
   */
  private requestProjectId(req: IncomingMessage, url: URL, body?: unknown): string {
    return bodyProjectId(body) || pickProjectId(url.searchParams.get("projectId"), headerProjectId(req));
  }

  /**
   * Single project source of every route. Priority: `body.projectId` > `body.payload.projectId` >
   * query `projectId` > header `X-DevTailor-Project` > the fallback project (see
   * `DevTailorServerOptions.fallbackProject`; unchanged project-channel rule).
   * Callers that already read the body pass it in; streaming/GET routes pass nothing and fall back
   * to the query/header.
   */
  resolveProjectId(req: IncomingMessage, url: URL, body?: unknown): string {
    return this.requestProjectId(req, url, body) || this.defaultProjectId();
  }

  /** Does the caller's project match a turn / the active tab's project? Empty on either side matches. */
  private static projectsCompatible(a: string | null | undefined, b: string | null | undefined): boolean {
    return !a || !b || a === b;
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
    for (const turn of this.turns.values()) this.clearTurnTimers(turn);
    this.router.stop();
    // Bridge rule: a stopped server relays no verdicts. Pending cards resolve `cancelled` / dismissed.
    this.approvals.stop();
    this.questions.stop();
    this.approvalCards.clear();
    this.questionCards.clear();
    for (const c of this.clients.values()) c.res.end();
    this.clients.clear();
    this.turns.clear();
    this.processing.clear();
    this.queues.clear();
    const server = this.server;
    this.server = null;
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
    if (this.ownsStore) this.store.close();
  }

  // ── Public API used by the plugin ────────────────────────────────────────

  /**
   * Any browser tool call proves Claude is alive: refresh every in-flight turn's timers.
   * Every call also emits `tool_status` events (running before, success/error/timeout after; see
   * DEVTAILOR.md 「工具调用事件」). The tool's own result and exceptions are passed through unchanged.
   */
  async runBrowserAction(action: BrowserActionName, params: Record<string, unknown> = {}, projectId = ""): Promise<BrowserActionResult> {
    this.touchTurns(projectId);
    const requestId = `tool_${randomUUID()}`;
    const startedAt = Date.now();
    this.emitToolStatus({ projectId, toolName: action, requestId, toolStatus: "running" });
    try {
      const result = await this.dispatchBrowserAction(action, params, projectId, requestId);
      const failed = !result.ok;
      const code = result.error?.code;
      this.emitToolStatus({
        projectId,
        toolName: action,
        requestId: result.requestId || requestId,
        toolStatus: failed ? (code === "ACTION_TIMEOUT" ? "timeout" : "error") : "success",
        ...(failed ? { errorCode: code || "ACTION_FAILED" } : {}),
        durationMs: Math.max(0, Date.now() - startedAt),
      });
      return result;
    } catch (err) {
      this.emitToolStatus({
        projectId,
        toolName: action,
        requestId,
        toolStatus: "error",
        errorCode: "ACTION_FAILED",
        durationMs: Math.max(0, Date.now() - startedAt),
      });
      throw err;
    }
  }

  /** Route one browser tool call: element library (local store) / project mismatch / SSE round-trip. */
  private dispatchBrowserAction(
    action: BrowserActionName,
    params: Record<string, unknown>,
    projectId: string,
    requestId: string,
  ): Promise<BrowserActionResult> {
    if (isLocalElementAction(action)) {
      // Element library: local store, no taken-over tab needed (Bridge: BrowserActionRouter local handler).
      return Promise.resolve(runLocalElementAction(this.store, action, params, projectId || this.defaultProjectId(), requestId));
    }
    const activeProject = this.router.activeProjectId;
    if (this.router.activeClientId && !DevTailorServer.projectsCompatible(projectId, activeProject)) {
      return Promise.resolve({
        requestId,
        ok: false,
        error: { code: "PROJECT_MISMATCH", message: "The taken-over tab belongs to another project" },
      });
    }
    return this.router.run(action, params, requestId);
  }

  /** SSE clients that should see a tool_status event of `projectId` ([] = nobody: emit is a no-op). */
  private toolStatusTargets(projectId: string): string[] {
    const active = this.router.activeClientId;
    if (active) return [active];
    const out: string[] = [];
    for (const clientId of this.clients.keys()) {
      if (DevTailorServer.projectsCompatible(projectId, this.projectOf(clientId))) out.push(clientId);
    }
    return out;
  }

  /**
   * Emit one `tool_status` frame (never the tool's arguments / error message: name, ids, status,
   * error code and duration only). Fire-and-forget by design: no target client and any exception
   * (e.g. a dead SSE stream) are swallowed after logging, so a tool result is never affected.
   */
  private emitToolStatus(ev: {
    projectId: string;
    toolName: BrowserActionName;
    requestId: string;
    toolStatus: ToolStatusValue;
    errorCode?: string;
    durationMs?: number;
  }): void {
    try {
      const targets = this.toolStatusTargets(ev.projectId);
      for (const clientId of targets) {
        try {
          const payload: Record<string, unknown> = {
            type: "tool_status",
            tabId: clientId,
            toolName: ev.toolName,
            requestId: ev.requestId,
            toolStatus: ev.toolStatus,
          };
          if (ev.errorCode !== undefined) payload.errorCode = ev.errorCode;
          if (ev.durationMs !== undefined) payload.durationMs = ev.durationMs;
          this.sendRuntimeEvent(clientId, payload, ev.projectId || undefined);
        } catch (err) {
          this.log(`[tool_status] emit failed for ${clientId} (${ev.toolName} ${ev.toolStatus}): ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } catch (err) {
      this.log(`[tool_status] emit failed (${ev.toolName} ${ev.toolStatus}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  hasClient(clientId: string): boolean {
    return this.clients.has(clientId);
  }

  /** Is a turn of `projectId` in flight (started; queued reviews do not count)? */
  hasActiveTurnFor(projectId: string): boolean {
    for (const t of this.processing.values()) {
      if (DevTailorServer.projectsCompatible(projectId, t.projectId)) return true;
    }
    return false;
  }

  /** Is an SSE client of `projectId` connected? */
  hasClientFor(projectId: string): boolean {
    for (const clientId of this.clients.keys()) {
      if (DevTailorServer.projectsCompatible(projectId, this.projectOf(clientId))) return true;
    }
    return false;
  }

  /**
   * Division rule of the permission relay (`routes/approval.ts` asks this): a permission request of
   * `projectId` goes to the sidebar only when that project has an in-flight turn AND a connected SSE
   * client. Otherwise the Hub's own IM approval flow is used, unchanged.
   */
  canApproveInSidebar(projectId: string): boolean {
    return this.hasActiveTurnFor(projectId) && this.hasClientFor(projectId);
  }

  /**
   * Sidebar approval card for one Claude Code permission request — port of the Bridge's
   * `WSServer#requestChannelPermission`. Resolves `'allow'` / `'deny'` only for an explicit click;
   * `null` means "no verdict" (no compatible SSE client, 300s timeout, turn cancelled, server
   * stopped) — nothing is relayed then, so the terminal's permission dialog stays in charge.
   *
   * Only ids / state / elapsed time are logged: `tool_name`, `description` and `input_preview` never
   * reach the Hub log. Nothing is written to chat history, the pending table or an IM channel.
   */
  async requestPermission(input: {
    requestId: string;
    toolName: string;
    description: string;
    inputPreview: string;
    projectId?: string;
  }): Promise<"allow" | "deny" | null> {
    const projectId = input.projectId ?? "";
    const target = this.cardTargetClient(projectId);
    // No browser UI at all: relay nothing so the terminal's dialog takes over.
    if (!target) return null;
    const startedAt = Date.now();
    // `dispatch()` inside request() runs synchronously, so the hint / last id are still current.
    this.cardProjectHint = projectId;
    this.lastCardId = null;
    const pending = this.approvals.request({
      toolCallId: input.requestId,
      toolName: input.toolName,
      action: input.description,
      risk: "medium",
      detail: input.inputPreview,
    }, { targetClientId: target });
    this.cardProjectHint = null;
    const approvalId = this.lastCardId;
    this.lastCardId = null;
    const result = await pending;
    if (approvalId) this.approvalCards.delete(approvalId);
    this.log(
      `[approval] ${approvalId ?? "(unknown)"} ` +
      `${result.cancelled ? `cancelled(${result.reason ?? "cancelled"})` : (result.reason ?? result.decision)} ` +
      `(${Math.max(0, Date.now() - startedAt)}ms)`,
    );
    if (result.decision === "approved") {
      this.relayVerdict(input.requestId, "allow", projectId);
      return "allow";
    }
    if (result.decision === "rejected" && !result.cancelled && !result.reason) {
      this.relayVerdict(input.requestId, "deny", projectId);
      return "deny";
    }
    return null;
  }

  /**
   * Sidebar question card — port of the Bridge's `QuestionRouter` wiring. `null` = dismissed
   * (no answer: no client, timeout or stop); an answer is never invented.
   *
   * Transport only: no production caller yet (see DEVTAILOR.md「权限转发与审批/提问卡」).
   */
  async requestQuestion(input: QuestionRequestPayload & { projectId?: string }): Promise<Record<string, string | true> | null> {
    const projectId = input.projectId ?? "";
    this.cardProjectHint = projectId;
    this.lastCardId = null;
    const pending = this.questions.request({
      toolCallId: input.toolCallId,
      turnId: input.turnId,
      questions: input.questions,
    });
    this.cardProjectHint = null;
    const questionId = this.lastCardId;
    this.lastCardId = null;
    const answers = await pending;
    if (questionId) this.questionCards.delete(questionId);
    if (questionId) {
      this.log(`[question] ${questionId} ${answers ? "answered" : "dismissed"} (${input.questions.length} question(s))`);
    }
    return answers;
  }

  /** Answer one pending question card (POST /question-answer). false = unknown / already answered. */
  answerQuestion(input: QuestionAnswerInput): boolean {
    return this.questions.receiveAnswer(input);
  }

  /** Decide one pending approval card (POST /approval-decision). false = unknown / already decided. */
  decideApproval(input: { approvalId: string; decision: "approved" | "rejected"; feedback?: string }): boolean {
    return this.approvals.receiveDecision(input);
  }

  /**
   * Cancel every pending sidebar card of `projectId` (`/cancel`, a turn ending or a turn timeout):
   * the pending promise resolves `cancelled` / dismissed, nothing is relayed to the instance —
   * the same rule as the Bridge's `ApprovalRouter#cancel`. Another project's cards stay untouched.
   */
  cancelCardsFor(projectId: string, reason: "cancelled" | "stopped" = "cancelled"): void {
    const belongs = (scope: CardScope) => scope.projectId === projectId || scope.projectId === "";
    for (const [approvalId, scope] of [...this.approvalCards]) {
      if (!belongs(scope)) continue;
      // Cancel first (it broadcasts `approval_resolved` while the scope is still known), then forget.
      const cancelled = this.approvals.cancel(approvalId, reason);
      if (cancelled) this.approvalCards.delete(approvalId);
    }
    for (const [questionId, scope] of [...this.questionCards]) {
      if (!belongs(scope)) continue;
      const answered = this.questions.receiveAnswer({ questionId, answers: null });
      if (answered) this.questionCards.delete(questionId);
    }
  }

  /** Relay a sidebar verdict to the hub-client instance that raised the request (never for timeout). */
  private relayVerdict(requestId: string, behavior: "allow" | "deny", projectId: string): void {
    try {
      this.options.onPermissionVerdict?.({ requestId, behavior, projectId });
    } catch (err) {
      this.log(`[approval] verdict relay failed (${err instanceof Error ? err.message : String(err)})`);
    }
  }

  /**
   * Client that receives a card: the active tab of that project, else the client of that project's
   * in-flight turn (the turn initiator), else its first live SSE client. Never another project's.
   */
  private cardTargetClient(projectId: string): string | null {
    const active = this.router.activeClientId;
    if (active && this.clients.has(active) && DevTailorServer.projectsCompatible(projectId, this.projectOf(active))) return active;
    for (const turn of this.processing.values()) {
      if (!DevTailorServer.projectsCompatible(projectId, turn.projectId)) continue;
      if (this.clients.has(turn.clientId)) return turn.clientId;
    }
    for (const [clientId, client] of this.clients) {
      if (client.res.destroyed) continue;
      if (DevTailorServer.projectsCompatible(projectId, this.projectOf(clientId))) return clientId;
    }
    return null;
  }

  /**
   * Default target of a card being created (`QuestionRouter` asks through its `getActiveClientId`).
   * The project hint is set around `request()`, so a card reaches the SSE client of its own project
   * even when no tab has been taken over; outside a request the Bridge rule applies (active tab).
   */
  private activeCardTarget(): string | null {
    if (this.cardProjectHint !== null) return this.cardTargetClient(this.cardProjectHint);
    return this.router.activeClientId;
  }

  /**
   * Remember which project (and which client) a card belongs to. Called from the routers'
   * send/broadcast callbacks, which run synchronously inside `request()` (so `cardProjectHint` is
   * still the request's project).
   */
  private noteCard(
    kind: "approval" | "question",
    id: string | undefined,
    targetClientId?: string | null,
  ): CardScope | undefined {
    if (!id) return undefined;
    this.lastCardId = id;
    const map = kind === "approval" ? this.approvalCards : this.questionCards;
    const known = map.get(id);
    if (known) return known;
    const scope: CardScope = {
      projectId: this.cardProjectHint ?? (targetClientId ? this.projectOf(targetClientId) : ""),
      clientId: targetClientId ?? (this.cardProjectHint !== null ? this.cardTargetClient(this.cardProjectHint) : null),
    };
    map.set(id, scope);
    return scope;
  }

  private sendApproval(clientId: string, event: ApprovalEvent): boolean {
    if (event.type !== "approval_request") return this.send(clientId, event as unknown as Record<string, unknown>);
    this.noteCard("approval", event.approvalId, clientId);
    // The card contract lists `sessionId` (the sidebar keys the card to a session); every other
    // field is the Bridge's `approval_request` verbatim, nothing else is added.
    const sessionId = this.sessions.activeId(this.projectOf(clientId));
    return this.send(clientId, {
      ...(event as unknown as Record<string, unknown>),
      ...(sessionId ? { sessionId } : {}),
    });
  }

  /** `approval_pending` / `approval_resolved`: the card's project + owner only — never a broadcast. */
  private broadcastApproval(event: ApprovalEvent): void {
    const target = event.type === "approval_pending" ? event.targetClientId : null;
    if (event.type !== "approval_resolved") this.noteCard("approval", event.approvalId, target);
    this.sendCard(this.approvalCards.get(event.approvalId), event as unknown as Record<string, unknown>);
  }

  private sendQuestion(clientId: string, event: QuestionEvent): boolean {
    if (event.type === "question_request") this.noteCard("question", event.questionId, clientId);
    return this.send(clientId, event as unknown as Record<string, unknown>);
  }

  private broadcastQuestion(event: QuestionEvent): void {
    const target = event.type === "question_pending" ? event.targetClientId : null;
    if (event.type !== "question_resolved") this.noteCard("question", event.questionId, target);
    this.sendCard(this.questionCards.get(event.questionId), event as unknown as Record<string, unknown>);
  }

  /**
   * Send one card event to the scope's clients: the owner always, the rest of the project's clients
   * only while the project is known (`approval_pending` / `question_pending` observers). An unknown
   * scope falls back to the active tab alone — a card event is never sent to everybody.
   */
  private sendCard(scope: CardScope | undefined, msg: Record<string, unknown>): void {
    // The pending event answers "who owns this card?" — record it before anyone reads the scope.
    if (scope && typeof msg.targetClientId === "string" && msg.targetClientId) scope.clientId = msg.targetClientId;
    const projectId = scope?.projectId ?? "";
    const owner = scope?.clientId ?? null;
    if (owner) this.send(owner, msg);
    if (!projectId) return;
    for (const clientId of this.clients.keys()) {
      if (clientId === owner) continue;
      if (!DevTailorServer.projectsCompatible(projectId, this.projectOf(clientId))) continue;
      this.send(clientId, msg);
    }
  }

  /** Most recent in-flight (started) turn for a client (or across all clients when omitted). */
  latestTurnFor(clientId?: string, projectId?: string): string | null {
    let best: Turn | null = null;
    for (const t of this.turns.values()) {
      if ((clientId === undefined || t.clientId === clientId) && DevTailorServer.projectsCompatible(projectId, t.projectId) && (!best || t.createdAt >= best.createdAt)) best = t;
    }
    return best ? best.turnId : null;
  }

  /**
   * Reply path (`reply` tool semantics, see DOM-Review docs/HANDOFF.md): stream `text` to the
   * turn's client with a paragraph separator between segments (and persist it as the assistant
   * message); `final` emits the single `done`. turn_id defaults to the latest in-flight turn.
   * Never throws; returns an error result for unknown/finished turns, missing turns and empty calls.
   * A disconnected tab does not fail the reply: it is still persisted and shows up on reconnect.
   */
  handleReply(input: { turnId?: string; text?: string; final?: boolean; projectId?: string }): ReplyResult {
    const { text, final } = input;
    if ((text === undefined || text === null) && final === undefined) {
      return { ok: false, error: "reply needs text and/or final" };
    }
    this.touchTurns(input.projectId);
    const explicit = typeof input.turnId === "string" && input.turnId !== "";
    const turnId = explicit ? input.turnId! : this.latestTurnFor(undefined, input.projectId);
    if (!turnId) return { ok: false, error: "No active turn to reply to." };
    const turn = this.turns.get(turnId);
    if (!turn) return { ok: false, error: `Turn ${turnId} is not active (finished, cancelled, timed out or unknown). Do not reply to it.` };
    if (!DevTailorServer.projectsCompatible(input.projectId, turn.projectId)) {
      return { ok: false, error: `Turn ${turnId} belongs to another project. Do not reply to it.` };
    }
    if (typeof text === "string" && text) {
      const delta = segmentSeparator(turn.tail) + text;
      turn.tail = text;
      if (!turn.assistant) turn.assistant = this.sessions.startAssistantMessage(turn.projectId, turn.sessionId);
      this.sessions.appendAssistantDelta(turn.projectId, turn.sessionId, turn.assistant, delta);
      this.sessions.trim(turn.projectId, turn.sessionId);
      this.sendRuntimeEvent(turn.clientId, {
        type: "stream",
        turnId,
        sessionId: turn.sessionId,
        delta,
        appendAssistantDelta: true,
        displayMessage: turn.assistant,
      }, turn.projectId);
    }
    if (final === true) {
      this.releaseTurn(turn);
      this.sendRuntimeEvent(turn.clientId, {
        type: "done", turnId, sessionId: turn.sessionId, summary: "Done", reason: "end_turn",
      }, turn.projectId);
      this.startNext(turn.clientId);
    }
    return { ok: true, turnId };
  }

  /** Back-compat boolean wrapper used by plugin.send(). */
  reply(turnId: string, text: string, final = true): boolean {
    return this.handleReply({ turnId, text, final }).ok;
  }

  /**
   * Cancel the client's in-flight turn and drop its queue. Returns the cancelled turn id, or null
   * (queue is cleared either way). Late replies for the turn are rejected afterwards.
   */
  cancelLatest(clientId: string): string | null {
    this.queues.delete(clientId);
    const turn = this.processing.get(clientId);
    if (!turn) return null;
    this.releaseTurn(turn);
    this.sendRuntimeEvent(clientId, { type: "tool_status", tabId: clientId, sessionId: turn.sessionId, toolStatus: "canceled" }, turn.projectId);
    this.sendRuntimeEvent(clientId, {
      type: "done", turnId: turn.turnId, tabId: clientId, sessionId: turn.sessionId, summary: "Cancelled", reason: "cancelled",
    }, turn.projectId);
    this.startNext(clientId);
    return turn.turnId;
  }

  // ── Turn lifecycle ───────────────────────────────────────────────────────

  private clearTurnTimers(turn: Turn): void {
    if (turn.timeoutTimer) clearTimeout(turn.timeoutTimer);
    if (turn.noticeTimer) clearTimeout(turn.noticeTimer);
    turn.timeoutTimer = null;
    turn.noticeTimer = null;
  }

  /** Remove a turn from the in-flight sets (so later replies are rejected) and free the serial slot. */
  private releaseTurn(turn: Turn): void {
    this.clearTurnTimers(turn);
    this.turns.delete(turn.turnId);
    if (this.processing.get(turn.clientId) === turn) this.processing.delete(turn.clientId);
    // A turn that ends (final reply, /cancel, timeout) can no longer act on an approval: its pending
    // sidebar cards are cancelled, so the agent gets `cancelled` and never a late allow.
    this.cancelCardsFor(turn.projectId, "cancelled");
  }

  private armTimeout(turn: Turn): void {
    if (turn.timeoutTimer) clearTimeout(turn.timeoutTimer);
    turn.timeoutTimer = setTimeout(() => this.onTurnTimeout(turn), this.replyTimeoutMs);
    turn.timeoutTimer.unref();
  }

  /** Reply / browser tool call seen: every in-flight turn restarts its timeout and drops the wait hint. */
  private touchTurns(projectId?: string): void {
    for (const turn of this.turns.values()) {
      if (!DevTailorServer.projectsCompatible(projectId, turn.projectId)) continue;
      if (turn.noticeTimer) {
        clearTimeout(turn.noticeTimer);
        turn.noticeTimer = null;
      }
      this.armTimeout(turn);
    }
  }

  private onTurnTimeout(turn: Turn): void {
    if (this.turns.get(turn.turnId) !== turn) return;
    this.log(`turn ${turn.turnId} timed out without final`);
    this.releaseTurn(turn);
    this.sendRuntimeEvent(turn.clientId, {
      type: "error", turnId: turn.turnId, sessionId: turn.sessionId, message: REPLY_TIMEOUT_MESSAGE,
    }, turn.projectId);
    this.startNext(turn.clientId);
  }

  private onNoticeDelay(turn: Turn): void {
    turn.noticeTimer = null;
    if (this.turns.get(turn.turnId) !== turn || this.noticeSent) return;
    this.noticeSent = true;
    // Transient: no appendAssistantDelta / displayMessage, never persisted.
    this.sendRuntimeEvent(turn.clientId, { type: "stream", turnId: turn.turnId, sessionId: turn.sessionId, delta: WAIT_NOTICE_TEXT }, turn.projectId);
  }

  /** Start the next queued review of a client (serial). Emits queue_status depth 0 when drained. */
  private startNext(clientId: string): void {
    if (this.processing.has(clientId)) return;
    const queue = this.queues.get(clientId);
    while (queue && queue.length > 0) {
      const pending = queue.shift()!;
      const projectId = pending.projectId;
      if (!this.hasOnlineInstance(projectId)) {
        // The Claude instance vanished while the review waited: tell the sidebar, do not hang.
        this.sendRuntimeEvent(clientId, {
          type: "error", turnId: pending.turnId, sessionId: pending.sessionId, message: NO_INSTANCE_MESSAGE,
        }, projectId);
        continue;
      }
      const display = this.sessions.get(projectId, pending.sessionId) ?? this.sessions.getOrCreate(projectId);
      const turn: Turn = {
        turnId: pending.turnId, clientId, projectId, sessionId: display.id, createdAt: Date.now(),
        tail: null, assistant: null, timeoutTimer: null, noticeTimer: null,
      };
      this.processing.set(clientId, turn);
      this.turns.set(turn.turnId, turn);
      this.sendRuntimeEvent(clientId, { type: "queue_status", tabId: clientId, sessionId: display.id, queueDepth: queue.length }, projectId);
      const userMessage = this.sessions.appendUserMessage(projectId, display.id, pending.payload);
      this.sendRuntimeEvent(clientId, { type: "display_message", tabId: clientId, sessionId: display.id, displayMessage: userMessage }, projectId);
      this.armTimeout(turn);
      if (!this.noticeSent) {
        turn.noticeTimer = setTimeout(() => this.onNoticeDelay(turn), this.noticeDelayMs);
        turn.noticeTimer.unref();
      }
      try {
        this.options.onReview?.({
          turnId: turn.turnId, clientId, projectId, sessionId: display.id,
          pageUrl: str(pending.payload.pageUrl), content: pending.content, meta: pending.meta,
        });
        return;
      } catch (err) {
        this.log(`onReview failed: ${err instanceof Error ? err.message : String(err)}`);
        this.releaseTurn(turn);
        this.sendRuntimeEvent(clientId, { type: "error", turnId: turn.turnId, sessionId: display.id, message: "Hub failed to accept the review" }, projectId);
      }
    }
    this.queues.delete(clientId);
    this.sendRuntimeEvent(clientId, { type: "queue_status", tabId: clientId, queueDepth: 0 }, this.clientProjects.get(clientId));
  }

  // ── Session state helpers ────────────────────────────────────────────────

  private projectOf(clientId: string): string {
    return this.clientProjects.get(clientId) ?? "";
  }

  private rememberProject(clientId: string, projectId: string): void {
    if (clientId) this.clientProjects.set(clientId, projectId);
  }

  private isClientProcessingSession(clientId: string, sessionId: string | null): boolean {
    if (!sessionId) return false;
    return this.processing.get(clientId)?.sessionId === sessionId;
  }

  private runtimeState(clientId: string, sessionId: string | null, projectId: string): Record<string, unknown> {
    return {
      activeSessionId: this.sessions.activeId(projectId),
      isProcessing: sessionId ? this.isClientProcessingSession(clientId, sessionId) : this.processing.has(clientId),
      processingSessionId: this.processing.get(clientId)?.sessionId ?? null,
    };
  }

  /** stream / tool_status / done / error / queue_status / display_message: always carry session + processing state. */
  private sendRuntimeEvent(clientId: string, msg: Record<string, unknown>, projectId?: string): void {
    const pid = projectId ?? this.projectOf(clientId);
    const sessionId = (typeof msg.sessionId === "string" && msg.sessionId) || this.sessions.activeId(pid);
    this.send(clientId, { ...msg, sessionId, ...this.runtimeState(clientId, sessionId, pid) });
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
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-DevTailor-Client, X-DevTailor-Project");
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
        return this.handleReview(req, res, url);
      case "POST /cancel":
        return this.handleCancel(req, res, url);
      case "POST /activate":
        return this.handleActivate(req, res, url);
      case "POST /browser-action-result":
        return this.handleBrowserActionResult(req, res);
      case "POST /approval-decision":
        return this.handleApprovalDecision(req, res);
      case "POST /question-answer":
        return this.handleQuestionAnswer(req, res);
      case "GET /health":
        return this.handleHealth(url, req, res, guard.trusted);
      case "POST /new-session":
        return this.handleNewSession(req, res, url);
      case "GET /sessions":
        return this.handleSessionsList(url, req, res);
      case "GET /sessions/active":
        return this.handleActiveSession(url, req, res);
      case "POST /sessions/load":
        // Retired in Bridge too: the sidebar recovers through /sessions/active.
        this.sendJson(res, 410, { ok: false, error: "Session loading has been removed" });
        return;
      case "POST /sessions/delete":
        return this.handleDeleteSession(req, res, url);
      default: {
        const exact = this.extraRoutes.get(route);
        const matched = exact ? { handler: exact, params: {} as Record<string, string> } : this.matchPatternRoute(req.method || "", url.pathname);
        if (matched) {
          await matched.handler({
            req, res, url, trusted: guard.trusted, params: matched.params,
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
      // No Origin / foreign Origin: liveness only. Do not add pid, paths or titles.
      this.sendJson(res, 200, { ok: true, protocolVersion: DEVTAILOR_PROTOCOL_VERSION });
      return;
    }
    const clientId = url.searchParams.get("clientId") || "";
    // Session state follows the request's project (query / header / fallback), like the session routes.
    const projectId = this.resolveProjectId(req, url);
    const fallback = this.fallbackProject();
    const activeSessionId = this.sessions.activeId(projectId);
    this.sendJson(res, 200, {
      ok: true,
      protocolVersion: DEVTAILOR_PROTOCOL_VERSION,
      hubInstanceId: this.instanceId,
      activeClientId: this.router.activeClientId,
      activeSessionId,
      isProcessing: clientId ? this.isClientProcessingSession(clientId, activeSessionId) : false,
      processingSessionId: clientId ? this.processing.get(clientId)?.sessionId ?? null : null,
      // Fallback project: the sidebar shows its name and whether a Claude instance took it over.
      projectId: fallback.projectId,
      projectName: fallback.projectName,
      projects: this.options.listProjects?.() ?? [],
    });
  }

  /** Fallback project (`projectId` + `projectName`) of the project channel; `""`/`""` when no instance. */
  private fallbackProject(): { projectId: string; projectName: string } {
    const resolved = this.options.fallbackProject?.();
    if (resolved) return { projectId: resolved.projectId ?? "", projectName: resolved.projectName ?? "" };
    // Only a custom defaultProjectId was injected: the name is unknown, the id is not.
    return { projectId: this.defaultProjectId(), projectName: "" };
  }

  private handleEvents(url: URL, req: IncomingMessage, res: ServerResponse): void {
    const clientId = url.searchParams.get("clientId") || "default";
    // Query `projectId` or the `X-DevTailor-Project` header scope the session shown in `connected`.
    // No explicit project -> keep the client's last project (not the fallback: reconnect must not
    // move an already-scoped tab to another project).
    const projectId = this.requestProjectId(req, url);
    if (projectId) this.rememberProject(clientId, projectId);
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
    const activeDisplay = this.sessions.current(this.projectOf(clientId));
    this.send(clientId, {
      type: "connected",
      tabId: clientId,
      activeClientId: this.router.activeClientId,
      isActiveClient: this.router.activeClientId === clientId,
      hubInstanceId: this.instanceId,
      activeSessionId: activeDisplay?.id ?? null,
      activeSessionTitle: activeDisplay?.title ?? null,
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

  private async handleActivate(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    try {
      const msg = (await this.readJson(req)) as { clientId?: string; tabId?: string; projectId?: string };
      const clientId = msg.clientId || msg.tabId || "default";
      if (!this.clients.has(clientId)) {
        this.sendJson(res, 409, { ok: false, error: "SSE client is not connected" });
        return;
      }
      // The tab's project: body / query / header, else the client's last project, else the fallback
      // project (same priority as resolveProjectId, with the client memory in between).
      const projectId = this.requestProjectId(req, url, msg) || this.clientProjects.get(clientId) || this.defaultProjectId();
      this.router.activate(clientId, projectId || null, null);
      this.broadcastActiveClient();
      // Bridge behaviour: a (re)connecting / activated tab gets the cards still awaiting an answer.
      this.approvals.resendPending(clientId);
      this.questions.resendPending(clientId);
      this.sendJson(res, 200, { ok: true, activeClientId: clientId });
    } catch (err) {
      this.sendBodyError(res, err, "Invalid request");
    }
  }

  /**
   * POST /approval-decision — the sidebar clicked "allow" / "deny". Contract of the Bridge:
   * 400 without `approvalId` + a valid `decision`, 200 `{ok:true}` for the first decision,
   * 409 `{ok:false}` for an unknown / already decided id. Never logs the tool name or the preview.
   */
  private async handleApprovalDecision(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const body = (await this.readJson(req)) as { approvalId?: unknown; decision?: unknown; feedback?: unknown };
      const approvalId = typeof body.approvalId === "string" ? body.approvalId : "";
      const decision: "approved" | "rejected" | null =
        body.decision === "approved" ? "approved" : body.decision === "rejected" ? "rejected" : null;
      if (!approvalId || !decision) {
        this.sendJson(res, 400, { ok: false, error: "Missing approvalId or decision" });
        return;
      }
      const startedAt = Date.now();
      const accepted = this.approvals.receiveDecision({
        approvalId,
        decision,
        feedback: typeof body.feedback === "string" ? body.feedback : undefined,
      });
      this.log(`[approval] ${approvalId} ${accepted ? decision : "rejected-unknown"} (${Math.max(0, Date.now() - startedAt)}ms)`);
      this.sendJson(res, accepted ? 200 : 409, { ok: accepted });
    } catch (err) {
      this.sendBodyError(res, err, "Invalid approval decision");
    }
  }

  /** POST /question-answer — Bridge contract: 400 without `questionId`, 200 first answer, 409 otherwise. */
  private async handleQuestionAnswer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const body = (await this.readJson(req)) as { questionId?: unknown; answers?: unknown };
      const questionId = typeof body.questionId === "string" ? body.questionId : "";
      if (!questionId) {
        this.sendJson(res, 400, { ok: false, error: "Missing questionId" });
        return;
      }
      const answers = body.answers && typeof body.answers === "object"
        ? (body.answers as Record<string, string | true>)
        : null;
      const accepted = this.questions.receiveAnswer({ questionId, answers });
      this.sendJson(res, accepted ? 200 : 409, { ok: accepted });
    } catch (err) {
      this.sendBodyError(res, err, "Invalid question answer");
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

  /** Payload → notification text + meta of `review-content.ts` (screenshots land in `imagesDir`). */
  private reviewContent(
    payload: ReviewPayloadLike & { pageUrl?: unknown },
    turnId: string,
    projectId: string,
    clientId: string,
  ): ReturnType<typeof buildReviewContent> {
    // The extension's JSON is untrusted: `buildPrompt` skips every mistyped field, so the
    // payload is handed over as-is (same convention as `ReviewPromptPayload`'s doc comment).
    return buildReviewContent(payload as ReviewPromptPayload, {
      turnId,
      imagesDir: this.imagesDir,
      designDocPaths: this.designDocPaths(projectId),
      clientId,
    });
  }

  private async handleReview(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    try {
      const msg = (await this.readJson(req)) as {
        type?: string;
        clientId?: string;
        tabId?: string;
        projectId?: string;
        payload?: ReviewPayloadLike & { pageUrl?: unknown; projectId?: unknown };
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
      const projectId = this.resolveProjectId(req, url, msg);
      this.rememberProject(clientId, projectId);
      if (!this.hasOnlineInstance(projectId)) {
        // Never swallow silently: structured error to the caller and a visible hint in the sidebar.
        this.sendJson(res, 503, { ok: false, error: "no_claude_instance", message: NO_INSTANCE_MESSAGE });
        this.sendRuntimeEvent(clientId, { type: "error", message: NO_INSTANCE_MESSAGE, code: "no_claude_instance" }, projectId);
        return;
      }
      const queue = this.queues.get(clientId) ?? [];
      if (queue.length >= MAX_REVIEW_QUEUE_DEPTH) {
        this.sendJson(res, 429, {
          ok: false,
          error: `Review queue full (max ${MAX_REVIEW_QUEUE_DEPTH}). Wait for current reviews to complete.`,
          queueDepth: queue.length,
          maxDepth: MAX_REVIEW_QUEUE_DEPTH,
        });
        return;
      }
      const display = this.sessions.getOrCreate(projectId);
      const turnId = randomUUID().replace(/-/g, "").slice(0, 12);
      const queueDepth = queue.length + 1;
      const isProcessing = this.processing.has(clientId);
      // Full prompt + screenshots (written now, keyed by the turn id) + design spec paths.
      const { content, meta } = await this.reviewContent(msg.payload, turnId, projectId, clientId);
      this.sendJson(res, 202, {
        ok: true,
        queued: isProcessing || queueDepth > 1,
        queueDepth,
        sessionId: display.id,
        isProcessing,
        turnId,
      });
      queue.push({ turnId, payload: msg.payload, projectId, sessionId: display.id, content, meta });
      this.queues.set(clientId, queue);
      this.sendRuntimeEvent(clientId, { type: "queue_status", tabId: clientId, sessionId: display.id, queueDepth: queue.length }, projectId);
      this.startNext(clientId);
    } catch (err) {
      this.sendBodyError(res, err, "Invalid request body");
    }
  }

  private async handleCancel(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    try {
      const msg = (await this.readJson(req)) as { clientId?: string; tabId?: string; projectId?: string };
      const clientId = msg.clientId || msg.tabId || "default";
      // Project of the turn being cancelled: the request's explicit project (body / query / header)
      // wins, else the running turn's project, else the unified fallback
      // (`resolveProjectId`); keeps routing to the instance that actually runs the turn.
      const running = this.processing.get(clientId);
      const cancelProject =
        this.requestProjectId(req, url, msg) || running?.projectId || this.resolveProjectId(req, url, msg);
      const turnId = this.cancelLatest(clientId);
      if (!turnId) {
        this.sendJson(res, 200, { ok: true, canceled: false, reason: "not_running" });
        return;
      }
      this.sendJson(res, 200, { ok: true, canceled: true });
      try {
        this.options.onCancel?.({ turnId, clientId, projectId: cancelProject });
      } catch (err) {
        this.log(`onCancel failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    } catch (err) {
      this.sendBodyError(res, err, "Invalid request body");
    }
  }

  // ── Display sessions ─────────────────────────────────────────────────────

  private async handleNewSession(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    try {
      const msg = (await this.readJson(req)) as { clientId?: string; tabId?: string; projectId?: string };
      const clientId = msg.clientId || msg.tabId || "default";
      const projectId = this.resolveProjectId(req, url, msg);
      this.rememberProject(clientId, projectId);
      if (this.processing.has(clientId)) {
        this.sendJson(res, 409, { ok: false, error: "Cannot create a new session while a request is running" });
        return;
      }
      const current = this.sessions.current(projectId);
      const reused = Boolean(current && this.sessions.isEmpty(current));
      const display = current && reused ? current : this.sessions.create(projectId);
      this.sessions.setActive(projectId, display.id);
      this.queues.delete(clientId);
      this.sendJson(res, 200, { ok: true, reset: true, reused, sessionId: display.id, sessionTitle: display.title });
      this.send(clientId, { type: "session_reset", tabId: clientId, reason: "user_requested", sessionId: display.id });
      this.send(clientId, { type: "session_info", tabId: clientId, sessionId: display.id, sessionTitle: display.title });
      this.log(`[Session] ${reused ? "Reused empty" : "New"} display session for ${clientId}: ${display.id}`);
    } catch (err) {
      this.sendBodyError(res, err, "Invalid request");
    }
  }

  private handleSessionsList(url: URL, req: IncomingMessage, res: ServerResponse): void {
    const projectId = this.resolveProjectId(req, url);
    const activeSessionId = this.sessions.getOrCreate(projectId).id;
    const sessions = this.sessions.list(projectId).map((s) => this.sessions.publicSession(s));
    this.sendJson(res, 200, { ok: true, supported: true, activeSessionId, sessions });
  }

  private handleActiveSession(url: URL, req: IncomingMessage, res: ServerResponse): void {
    const clientId = url.searchParams.get("clientId") || "default";
    const projectId = this.resolveProjectId(req, url);
    this.rememberProject(clientId, projectId);
    const display = this.sessions.getOrCreate(projectId);
    this.sendJson(res, 200, {
      ok: true,
      session: this.sessions.publicSession(display),
      messages: display.messages,
      activeSessionId: display.id,
      isProcessing: this.isClientProcessingSession(clientId, display.id),
      processingSessionId: this.processing.get(clientId)?.sessionId ?? null,
    });
  }

  private async handleDeleteSession(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    try {
      const msg = (await this.readJson(req)) as { clientId?: string; tabId?: string; sessionId?: string; projectId?: string };
      const clientId = msg.clientId || msg.tabId || "default";
      const projectId = this.resolveProjectId(req, url, msg);
      this.rememberProject(clientId, projectId);
      const sessionId = msg.sessionId;
      if (!sessionId) {
        this.sendJson(res, 400, { ok: false, error: "Missing sessionId" });
        return;
      }
      if (!this.sessions.get(projectId, sessionId)) {
        this.sendJson(res, 404, { ok: false, error: "Session not found" });
        return;
      }
      const wasActive = this.sessions.activeId(projectId) === sessionId;
      this.sessions.delete(projectId, sessionId);
      if (!wasActive) {
        const active = this.sessions.current(projectId);
        this.sendJson(res, 200, { ok: true, deleted: sessionId, activeSessionId: active?.id ?? null, activeSessionTitle: active?.title ?? null });
        return;
      }
      const next = this.sessions.getOrCreate(projectId);
      this.send(clientId, { type: "session_info", tabId: clientId, sessionId: next.id, sessionTitle: next.title });
      this.send(clientId, {
        type: "session_snapshot",
        tabId: clientId,
        sessionId: next.id,
        sessionTitle: next.title,
        messages: next.messages,
        isProcessing: this.isClientProcessingSession(clientId, next.id),
        processingSessionId: this.processing.get(clientId)?.sessionId ?? null,
      });
      this.sendJson(res, 200, { ok: true, deleted: sessionId, activeSessionId: next.id, activeSessionTitle: next.title });
    } catch (err) {
      this.sendBodyError(res, err, "Failed to delete session");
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

