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
/**
 * Legacy header older clients still send. It is intentionally NOT read anywhere: project
 * scoping is gone, the header is only kept in the CORS allow-list so old clients keep working.
 */
export const DEVTAILOR_PROJECT_HEADER = "x-devtailor-project";
export const DEVTAILOR_INSTANCE_HEADER = "x-devtailor-instance";
const INSTANCE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
/** Sidebar approval / question card lifetime without an answer (same constant as the Bridge). */
export const APPROVAL_TIMEOUT_MS = 300_000;
export const QUESTION_TIMEOUT_MS = 300_000;
export const NO_INSTANCE_MESSAGE =
  "没有在线的 Claude Code 实例：请先在目标项目目录里用 scripts/claude-devtailor.sh 启动 Claude Code 并连上 Hub";
const MAX_BODY_BYTES = 12 * 1024 * 1024;
/** Review routing labels kept for `reply` (turn_id -> target); oldest are evicted beyond this. */
const MAX_REVIEW_TARGETS = 200;

/** Review handed to the Hub (becomes an InboundMessage in plugin.ts). Emitted right when /review is accepted. */
export interface DevTailorReview {
  turnId: string;
  clientId: string;
  instanceId: string;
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
  /** Online devtailor instances, newest first. Empty while Hub is locked. */
  listInstances?: () => Array<{ instanceId: string; name: string; lastActiveAt: number }>;
  /** Resolve an explicit instance, or the most recently active instance when omitted. */
  resolveInstance?: (instanceId?: string) => { instanceId: string } | null;
  /**
   * Does this Hub instance subscribe to `devtailor`? `plugin.ts` injects `filterBySubscription`.
   * Only subscribed instances may be diverted to a sidebar card (`canApproveInSidebar`).
   */
  isSubscribed?: (instanceId: string) => boolean;
  onReview?: (review: DevTailorReview) => void;
  /** Called on /cancel (plugin pushes kind=cancel to Claude). `turnId` = the client's latest review turn ('' when none). */
  onCancel?: (cancel: { turnId: string; clientId: string; instanceId: string }) => void;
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
  /** Sidebar approval card timeout (no decision -> deny). Default 300_000, same as the Bridge. */
  approvalTimeoutMs?: number;
  /** Question card timeout (no answer -> dismissed). Default 300_000, same as the Bridge. */
  questionTimeoutMs?: number;
  /**
   * A sidebar approval was answered: relay `allow`/`deny` back to the hub-client instance that
   * raised the permission request (plugin.ts -> hub-server's instance bus). Never called for a
   * timeout / cancelled / stopped approval (the terminal dialog stays in charge then).
   */
  onPermissionVerdict?: (verdict: { requestId: string; behavior: "allow" | "deny"; instanceId: string }) => void;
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
  /** Store shared with the session routes (global scope). */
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
  /** Claude instance that raised the card; verdicts and cancellation stay pinned to it. */
  instanceId: string;
  clientId: string | null;
}

/** Routing label of one review: where a `reply` carrying its turn_id goes (no lifecycle, just a lookup). */
interface ReviewTarget {
  clientId: string;
  instanceId: string;
  sessionId: string;
}

export type ReplyResult = { ok: true; turnId: string } | { ok: false; error: string };

/**
 * Value of the `tool_status` SSE event. `canceled` is the (unchanged) /cancel payload field;
 * `running` / `success` / `error` / `timeout` describe one browser tool call (start / end).
 */
export type ToolStatusValue = "running" | "success" | "error" | "timeout" | "canceled";

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function validInstanceId(value: unknown): string {
  return typeof value === "string" && INSTANCE_ID_PATTERN.test(value) ? value : "";
}

/** Contract priority: body > query > X-DevTailor-Instance. Invalid values mean unspecified. */
function requestInstanceId(req: IncomingMessage, url: URL, body?: unknown): string {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
  const raw = req.headers[DEVTAILOR_INSTANCE_HEADER];
  const header = Array.isArray(raw) ? raw[0] : raw;
  return validInstanceId(b.instanceId) || validInstanceId(url.searchParams.get("instanceId")) || validInstanceId(header);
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
  /** turn_id -> routing target of recent reviews (insertion order = age; capped at MAX_REVIEW_TARGETS). */
  private reviewTargets = new Map<string, ReviewTarget>();
  /** Last instance that actually received a review from each SSE client. */
  private clientInstances = new Map<string, string>();
  /** Design-spec library of /design-docs (set by the plugin after mountDesignDocs). */
  private designDocs: DesignDocs | null;
  /** Directory the review screenshots are written to (default: `imagesDir()`). */
  private readonly imagesDirOption: string | null;
  private extraRoutes = new Map<string, DevTailorRouteHandler>();
  /** Parameterized routes (`:name` segments), matched after exact routes. */
  private patternRoutes: Array<{ method: string; segments: string[]; handler: DevTailorRouteHandler }> = [];
  private releaseTimers = new Set<ReturnType<typeof setTimeout>>();
  private allowedOrigins = new WeakMap<ServerResponse, string>();
  private readonly log: (msg: string) => void;
  private readonly graceMs: number;
  private readonly resolveInstance: (instanceId?: string) => { instanceId: string } | null;
  /**
   * Scope of every in-flight sidebar card: the project it belongs to (bounds `*_pending` /
   * `*_resolved` to that project's SSE clients and `/cancel`) and the client it was addressed to.
   */
  private readonly approvalCards = new Map<string, CardScope>();
  private readonly questionCards = new Map<string, CardScope>();
  /** Instance of the card being created right now (set around `request()`, read by `noteCard`). */
  private cardInstanceHint: string | null = null;
  /** Id of the card created by the last `request()` call (same mechanism, see `noteCard`). */
  private lastCardId: string | null = null;

  constructor(private readonly options: DevTailorServerOptions = {}) {
    this.port = options.port ?? DEFAULT_DEVTAILOR_PORT;
    this.log = options.log ?? (() => {});
    this.graceMs = options.activeClientGraceMs ?? ACTIVE_CLIENT_GRACE_MS;
    this.resolveInstance = options.resolveInstance ?? ((instanceId) => ({ instanceId: instanceId || "default" }));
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

  /** Enabled DESIGN.md paths of the global design library ([] when none is mounted). */
  designDocPaths(): string[] {
    try {
      return this.designDocs?.getEnabledDesignDocPaths() ?? [];
    } catch (err) {
      this.log(`design docs lookup failed: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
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
    // Bridge rule: a stopped server relays no verdicts. Pending cards resolve `cancelled` / dismissed.
    this.approvals.stop();
    this.questions.stop();
    this.approvalCards.clear();
    this.questionCards.clear();
    for (const c of this.clients.values()) c.res.end();
    this.clients.clear();
    this.reviewTargets.clear();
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
   * Every call emits `tool_status` events (running before, success/error/timeout after; see
   * DEVTAILOR.md 「工具调用事件」). The tool's own result and exceptions are passed through unchanged.
   */
  async runBrowserAction(action: BrowserActionName, params: Record<string, unknown> = {}): Promise<BrowserActionResult> {
    const requestId = `tool_${randomUUID()}`;
    const startedAt = Date.now();
    this.emitToolStatus({ toolName: action, requestId, toolStatus: "running" });
    try {
      const result = await this.dispatchBrowserAction(action, params, requestId);
      const failed = !result.ok;
      const code = result.error?.code;
      this.emitToolStatus({
        toolName: action,
        requestId: result.requestId || requestId,
        toolStatus: failed ? (code === "ACTION_TIMEOUT" ? "timeout" : "error") : "success",
        ...(failed ? { errorCode: code || "ACTION_FAILED" } : {}),
        durationMs: Math.max(0, Date.now() - startedAt),
      });
      return result;
    } catch (err) {
      this.emitToolStatus({
        toolName: action,
        requestId,
        toolStatus: "error",
        errorCode: "ACTION_FAILED",
        durationMs: Math.max(0, Date.now() - startedAt),
      });
      throw err;
    }
  }

  /** Route one browser tool call: element library (global store) or the SSE round-trip. */
  private dispatchBrowserAction(
    action: BrowserActionName,
    params: Record<string, unknown>,
    requestId: string,
  ): Promise<BrowserActionResult> {
    if (isLocalElementAction(action)) {
      return Promise.resolve(runLocalElementAction(this.store, action, params, requestId));
    }
    return this.router.run(action, params, requestId);
  }

  /** SSE clients that should see a tool_status event ([] = nobody: emit is a no-op). */
  private toolStatusTargets(): string[] {
    const active = this.router.activeClientId;
    if (active) return [active];
    return [...this.clients.keys()];
  }

  /**
   * Emit one `tool_status` frame (never the tool's arguments / error message: name, ids, status,
   * error code and duration only). Fire-and-forget by design: no target client and any exception
   * (e.g. a dead SSE stream) are swallowed after logging, so a tool result is never affected.
   */
  private emitToolStatus(ev: {
    toolName: BrowserActionName;
    requestId: string;
    toolStatus: ToolStatusValue;
    errorCode?: string;
    durationMs?: number;
  }): void {
    try {
      const targets = this.toolStatusTargets();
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
          this.sendRuntimeEvent(clientId, payload);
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

  /**
   * Division rule of the permission relay (`routes/approval.ts` asks this). A permission request goes
   * to the sidebar only when BOTH hold:
   *  1. the instance that raised it subscribes to `devtailor` (`isSubscribed`, injected by plugin.ts
   *     through `filterBySubscription`), and
   *  2. at least one currently connected SSE client has actually had a review delivered to that
   *     instance (its most recent review target). A client that merely connected — or one whose last
   *     review went to a different instance — is not enough: the card must land where Claude really is.
   *
   * Otherwise the Hub's own IM approval flow is used, unchanged. Read-only: nothing is registered,
   * persisted or pushed here.
   */
  canApproveInSidebar(instanceId: string): boolean {
    if (!instanceId || !this.options.isSubscribed?.(instanceId)) return false;
    for (const clientId of this.clients.keys()) {
      const client = this.clients.get(clientId);
      if (!client || client.res.destroyed) continue;
      // Last review of this client that was actually accepted and delivered (`rememberReview`).
      const latest = this.latestTarget(clientId);
      if (latest && latest.target.instanceId === instanceId) return true;
      // Fallback for a client that never completed a review but had one routed (defensive; normally
      // `reviewTargets` covers it): the instance recorded on its last /review.
      if (!latest && this.clientInstances.get(clientId) === instanceId) return true;
    }
    return false;
  }

  /**
   * Sidebar approval card for one Claude Code permission request — port of the Bridge's
   * `WSServer#requestChannelPermission`. Resolves `'allow'` / `'deny'` only for an explicit click;
   * `null` means "no verdict" (no compatible SSE client, 300s timeout, /cancel, server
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
    instanceId?: string;
  }): Promise<"allow" | "deny" | null> {
    const instanceId = input.instanceId ?? this.resolveInstance()?.instanceId ?? "";
    const target = this.cardTargetClient();
    // No browser UI at all: relay nothing so the terminal's dialog takes over.
    if (!target) return null;
    const startedAt = Date.now();
    // `dispatch()` inside request() runs synchronously, so the hint / last id are still current.
    this.cardInstanceHint = instanceId;
    this.lastCardId = null;
    const pending = this.approvals.request({
      toolCallId: input.requestId,
      toolName: input.toolName,
      action: input.description,
      risk: "medium",
      detail: input.inputPreview,
    }, { targetClientId: target });
    this.cardInstanceHint = null;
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
      this.relayVerdict(input.requestId, "allow", instanceId);
      return "allow";
    }
    if (result.decision === "rejected" && !result.cancelled && !result.reason) {
      this.relayVerdict(input.requestId, "deny", instanceId);
      return "deny";
    }
    return null;
  }

  /**
   * Sidebar question card — port of the Bridge's `QuestionRouter` wiring. `null` = dismissed
   * (no answer: no client, timeout or stop); an answer is never invented.
   *
   * Transport only: no production caller yet (see DEVTAILOR.md「权限转发与审批/提问卡」). When a
   * caller does pass one, `instanceId` must be the instance that asked the question; omitting it
   * falls back to the most recently active subscribed instance (`resolveInstance`), never to a
   * random "most active" client.
   */
  async requestQuestion(input: QuestionRequestPayload & { instanceId?: string }): Promise<Record<string, string | true> | null> {
    const instanceId = input.instanceId ?? this.resolveInstance()?.instanceId ?? "";
    this.cardInstanceHint = instanceId;
    this.lastCardId = null;
    const pending = this.questions.request({
      toolCallId: input.toolCallId,
      turnId: input.turnId,
      questions: input.questions,
    });
    this.cardInstanceHint = null;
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
   * Cancel every pending sidebar card of `instanceId` (`/cancel`); returns how many were cancelled:
   * the pending promise resolves `cancelled` / dismissed, nothing is relayed to the instance —
   * the same rule as the Bridge's `ApprovalRouter#cancel`. Another instance's cards stay untouched.
   */
  cancelCardsFor(instanceId: string, reason: "cancelled" | "stopped" = "cancelled"): number {
    let count = 0;
    const belongs = (scope: CardScope) => scope.instanceId === instanceId;
    for (const [approvalId, scope] of [...this.approvalCards]) {
      if (!belongs(scope)) continue;
      // Cancel first (it broadcasts `approval_resolved` while the scope is still known), then forget.
      const cancelled = this.approvals.cancel(approvalId, reason);
      if (cancelled) {
        this.approvalCards.delete(approvalId);
        count++;
      }
    }
    for (const [questionId, scope] of [...this.questionCards]) {
      if (!belongs(scope)) continue;
      const answered = this.questions.receiveAnswer({ questionId, answers: null });
      if (answered) {
        this.questionCards.delete(questionId);
        count++;
      }
    }
    return count;
  }

  /** Relay a sidebar verdict to the hub-client instance that raised the request (never for timeout). */
  private relayVerdict(requestId: string, behavior: "allow" | "deny", instanceId: string): void {
    try {
      this.options.onPermissionVerdict?.({ requestId, behavior, instanceId });
    } catch (err) {
      this.log(`[approval] verdict relay failed (${err instanceof Error ? err.message : String(err)})`);
    }
  }

  /**
   * Client that receives a card: the active tab, else the client of the most recent review (if
   * still connected), else the first live SSE client.
   */
  private cardTargetClient(): string | null {
    const active = this.router.activeClientId;
    if (active && this.clients.has(active)) return active;
    const recent = this.latestTarget(undefined, (t) => this.clients.has(t.clientId));
    if (recent) return recent.target.clientId;
    for (const [clientId, client] of this.clients) if (!client.res.destroyed) return clientId;
    return null;
  }

  /**
   * Default target of a card being created (`QuestionRouter` asks through its `getActiveClientId`).
   * The project hint is set around `request()`, so a card reaches the SSE client of its own project
   * even when no tab has been taken over; outside a request the Bridge rule applies (active tab).
   */
  private activeCardTarget(): string | null {
    return this.cardTargetClient();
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
      instanceId: this.cardInstanceHint ?? "",
      clientId: targetClientId ?? this.cardTargetClient(),
    };
    map.set(id, scope);
    return scope;
  }

  private sendApproval(clientId: string, event: ApprovalEvent): boolean {
    if (event.type !== "approval_request") return this.send(clientId, event as unknown as Record<string, unknown>);
    this.noteCard("approval", event.approvalId, clientId);
    // The card contract lists `sessionId` (the sidebar keys the card to a session); every other
    // field is the Bridge's `approval_request` verbatim, nothing else is added.
    const sessionId = this.sessions.activeId();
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
    const owner = scope?.clientId ?? null;
    if (owner) this.send(owner, msg);
    if (msg.type === "approval_pending" || msg.type === "question_pending" || msg.type === "approval_resolved" || msg.type === "question_resolved") {
      for (const clientId of this.clients.keys()) if (clientId !== owner) this.send(clientId, msg);
    }
  }

  /** Remember where a review's turn_id routes to (bounded: the oldest labels fall out). */
  private rememberReview(turnId: string, target: ReviewTarget): void {
    this.reviewTargets.set(turnId, target);
    while (this.reviewTargets.size > MAX_REVIEW_TARGETS) {
      const oldest = this.reviewTargets.keys().next().value;
      if (oldest === undefined) break;
      this.reviewTargets.delete(oldest);
    }
  }

  /** Most recent review matching the filters (newest first), with its turn id. */
  private latestTarget(
    clientId?: string,
    extra?: (t: ReviewTarget) => boolean,
  ): { turnId: string; target: ReviewTarget } | null {
    const entries = [...this.reviewTargets];
    for (let i = entries.length - 1; i >= 0; i--) {
      const [turnId, target] = entries[i];
      if (clientId !== undefined && target.clientId !== clientId) continue;
      if (extra && !extra(target)) continue;
      return { turnId, target };
    }
    return null;
  }

  /** Turn id of the most recent review of a client (or across clients when omitted). */
  latestTurnFor(clientId?: string): string | null {
    return this.latestTarget(clientId)?.turnId ?? null;
  }

  /**
   * Reply path (`reply` tool semantics): every call with text is ONE independent assistant message
   * (persisted, then streamed whole as `stream` + appendAssistantDelta + displayMessage so the
   * extension renders it as a new bubble). `turn_id` is only a routing label: explicit -> that
   * review's client/session; omitted -> the most recent review. `final` is accepted and ignored
   * (hub-client schema compat); no `done` is ever emitted.
   * Never throws. A disconnected tab does not fail the reply: it is persisted and shows on reconnect.
   */
  handleReply(input: { turnId?: string; text?: string; final?: boolean }): ReplyResult {
    const { text, final } = input;
    if ((text === undefined || text === null) && final === undefined) {
      return { ok: false, error: "reply needs text" };
    }
    const explicit = typeof input.turnId === "string" && input.turnId !== "";
    let turnId: string;
    let target: ReviewTarget;
    if (explicit) {
      const found = this.reviewTargets.get(input.turnId!);
      if (!found) return { ok: false, error: `Unknown turn_id ${input.turnId} (never seen or expired). Reply without turn_id to answer the latest review.` };
      turnId = input.turnId!;
      target = found;
    } else {
      const latest = this.latestTarget(undefined);
      if (!latest) return { ok: false, error: "No review to reply to: the sidebar has not sent anything yet." };
      turnId = latest.turnId;
      target = latest.target;
    }
    if (typeof text === "string" && text) {
      // The review's own session; fall back to the current one if it was deleted meanwhile.
      const display = this.sessions.get(target.sessionId) ?? this.sessions.getOrCreate();
      const assistant = this.sessions.startAssistantMessage(display.id);
      this.sessions.appendAssistantDelta(display.id, assistant, text);
      this.sessions.trim(display.id);
      this.sendRuntimeEvent(target.clientId, {
        type: "stream",
        turnId,
        sessionId: display.id,
        delta: text,
        appendAssistantDelta: true,
        displayMessage: assistant,
      });
    }
    return { ok: true, turnId };
  }

  /** Back-compat boolean wrapper used by plugin.send() (`final` is ignored). */
  reply(turnId: string, text: string, _final = true): boolean {
    return this.handleReply({ turnId, text }).ok;
  }

  // ── Session state helpers ────────────────────────────────────────────────

  private runtimeState(): Record<string, unknown> {
    return { activeSessionId: this.sessions.activeId() };
  }

  /** stream / tool_status / error / display_message: always carry sessionId + activeSessionId. */
  private sendRuntimeEvent(clientId: string, msg: Record<string, unknown>): void {
    const sessionId = (typeof msg.sessionId === "string" && msg.sessionId) || this.sessions.activeId();
    this.send(clientId, { ...msg, sessionId, ...this.runtimeState() });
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
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-DevTailor-Client, X-DevTailor-Project, X-DevTailor-Instance");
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
    const instances = this.options.listInstances?.() ?? [];
    this.sendJson(res, 200, {
      ok: true,
      protocolVersion: DEVTAILOR_PROTOCOL_VERSION,
      hubInstanceId: this.instanceId,
      activeClientId: this.router.activeClientId,
      activeSessionId: this.sessions.activeId(),
      instances,
      defaultInstanceId: instances[0]?.instanceId ?? "",
    });
  }


  private handleEvents(url: URL, req: IncomingMessage, res: ServerResponse): void {
    const clientId = url.searchParams.get("clientId") || "default";
    // Legacy `projectId` (query / header) is accepted and ignored; there is one global scope.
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
    const activeDisplay = this.sessions.current();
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
      const msg = (await this.readJson(req)) as { clientId?: string; tabId?: string };
      const clientId = msg.clientId || msg.tabId || "default";
      if (!this.clients.has(clientId)) {
        this.sendJson(res, 409, { ok: false, error: "SSE client is not connected" });
        return;
      }
      // Legacy `projectId` in the body/query/header is accepted and ignored.
      this.router.activate(clientId);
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
    clientId: string,
  ): ReturnType<typeof buildReviewContent> {
    // The extension's JSON is untrusted: `buildPrompt` skips every mistyped field, so the
    // payload is handed over as-is (same convention as `ReviewPromptPayload`'s doc comment).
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
        payload?: ReviewPayloadLike & { pageUrl?: unknown };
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
      // Legacy `projectId` (body / query / header) is accepted and ignored; instance selection is
      // body > query > X-DevTailor-Instance, else the most recently active subscribed instance.
      const requestedInstanceId = requestInstanceId(req, url, msg);
      const selected = this.resolveInstance(requestedInstanceId || undefined);
      if (!selected) {
        const anyOnline = Boolean(this.resolveInstance());
        const code = requestedInstanceId && anyOnline ? "instance_offline" : "no_claude_instance";
        const message = code === "instance_offline"
          ? `指定的 Claude Code 实例 ${requestedInstanceId} 不在线或未订阅 devtailor`
          : NO_INSTANCE_MESSAGE;
        this.sendJson(res, 503, { ok: false, error: code, code, message });
        this.sendRuntimeEvent(clientId, { type: "error", message, code });
        return;
      }
      this.clientInstances.set(clientId, selected.instanceId);
      const display = this.sessions.getOrCreate();
      const turnId = randomUUID().replace(/-/g, "").slice(0, 12);
      // Full prompt + screenshots (written now, keyed by the turn id) + design spec paths.
      const { content, meta, referencesAccepted } = await this.reviewContent(msg.payload, turnId, clientId);
      // Chat semantics: accepted = delivered. No queue, no serialization between reviews.
      this.rememberReview(turnId, { clientId, instanceId: selected.instanceId, sessionId: display.id });
      const userMessage = this.sessions.appendUserMessage(display.id, msg.payload);
      this.sendRuntimeEvent(clientId, { type: "display_message", tabId: clientId, sessionId: display.id, displayMessage: userMessage });
      try {
        this.options.onReview?.({
          turnId, clientId, instanceId: selected.instanceId, sessionId: display.id,
          pageUrl: str(msg.payload.pageUrl), content, meta,
        });
      } catch (err) {
        this.log(`onReview failed: ${err instanceof Error ? err.message : String(err)}`);
        this.sendRuntimeEvent(clientId, { type: "error", turnId, sessionId: display.id, message: "Hub failed to accept the review" });
      }
      // `referencesAccepted` is the extension's ack: it clears its pending references only when this
      // equals the number it sent, so an older Hub (no such field) never makes them disappear.
      this.sendJson(res, 202, { ok: true, turnId, sessionId: display.id, referencesAccepted });
    } catch (err) {
      this.sendBodyError(res, err, "Invalid request body");
    }
  }

  private async handleCancel(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    try {
      const msg = (await this.readJson(req)) as { clientId?: string; tabId?: string };
      const clientId = msg.clientId || msg.tabId || "default";
      // Pin to the instance that actually received this client's latest review (`reviewTargets`),
      // else to the last instance a /review was routed to. Legacy `projectId` is ignored.
      const latest = this.latestTarget(clientId);
      const targetInstanceId = latest?.target.instanceId ?? this.clientInstances.get(clientId) ?? "";
      const cardsCanceled = this.cancelCardsFor(targetInstanceId, "cancelled");
      if (!latest && cardsCanceled === 0) {
        this.sendJson(res, 200, { ok: true, canceled: false, reason: "nothing_to_cancel" });
        return;
      }
      const turnId = latest?.turnId ?? "";
      this.sendRuntimeEvent(clientId, {
        type: "tool_status", tabId: clientId, sessionId: latest?.target.sessionId, toolStatus: "canceled",
      });
      this.sendJson(res, 200, { ok: true, canceled: true });
      try {
        this.options.onCancel?.({ turnId, clientId, instanceId: targetInstanceId });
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
      const msg = (await this.readJson(req)) as { clientId?: string; tabId?: string };
      const clientId = msg.clientId || msg.tabId || "default";
      // Legacy `projectId` in the body / query / header is accepted and ignored.
      const current = this.sessions.current();
      const reused = Boolean(current && this.sessions.isEmpty(current));
      const display = current && reused ? current : this.sessions.create();
      this.sessions.setActive(display.id);
      this.sendJson(res, 200, { ok: true, reset: true, reused, sessionId: display.id, sessionTitle: display.title });
      this.send(clientId, { type: "session_reset", tabId: clientId, reason: "user_requested", sessionId: display.id });
      this.send(clientId, { type: "session_info", tabId: clientId, sessionId: display.id, sessionTitle: display.title });
      this.log(`[Session] ${reused ? "Reused empty" : "New"} display session for ${clientId}: ${display.id}`);
    } catch (err) {
      this.sendBodyError(res, err, "Invalid request");
    }
  }

  private handleSessionsList(url: URL, req: IncomingMessage, res: ServerResponse): void {
    // Legacy `projectId` (query / header) is accepted and ignored.
    const activeSessionId = this.sessions.getOrCreate().id;
    const sessions = this.sessions.list().map((s) => this.sessions.publicSession(s));
    this.sendJson(res, 200, { ok: true, supported: true, activeSessionId, sessions });
  }

  private handleActiveSession(url: URL, req: IncomingMessage, res: ServerResponse): void {
    const display = this.sessions.getOrCreate();
    this.sendJson(res, 200, {
      ok: true,
      session: this.sessions.publicSession(display),
      messages: display.messages,
      activeSessionId: display.id,
    });
  }

  private async handleDeleteSession(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    try {
      const msg = (await this.readJson(req)) as { clientId?: string; tabId?: string; sessionId?: string };
      const clientId = msg.clientId || msg.tabId || "default";
      const sessionId = msg.sessionId;
      if (!sessionId) {
        this.sendJson(res, 400, { ok: false, error: "Missing sessionId" });
        return;
      }
      if (!this.sessions.get(sessionId)) {
        this.sendJson(res, 404, { ok: false, error: "Session not found" });
        return;
      }
      const wasActive = this.sessions.activeId() === sessionId;
      this.sessions.delete(sessionId);
      if (!wasActive) {
        const active = this.sessions.current();
        this.sendJson(res, 200, { ok: true, deleted: sessionId, activeSessionId: active?.id ?? null, activeSessionTitle: active?.title ?? null });
        return;
      }
      const next = this.sessions.getOrCreate();
      this.send(clientId, { type: "session_info", tabId: clientId, sessionId: next.id, sessionTitle: next.title });
      this.send(clientId, {
        type: "session_snapshot",
        tabId: clientId,
        sessionId: next.id,
        sessionTitle: next.title,
        messages: next.messages,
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

