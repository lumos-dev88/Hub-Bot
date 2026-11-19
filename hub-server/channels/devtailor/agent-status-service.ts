/**
 * `POST /agent-status` service — the Hub half of "AI 状态（hooks 上报）".
 *
 * Ported verbatim (rules + security properties) from devtailor-bridge
 * `ws-server.ts` (`rotateAgentHookToken` / `removeAgentHookToken` /
 * `isAgentHookAuthorized` / `handleAgentStatus` / `applyAgentStatus` /
 * `notifyAgentTurn` / `currentAgentStatus`). See DEVTAILOR.md.
 *
 * Contract (fixed, mirrored by `hooks/devtailor-agent-report.cjs`):
 *  - A 32-hex token is generated with `randomBytes(16).toString('hex')` on every
 *    start and written to `<dataDir>/agent-hook-token` with mode 0600 (chmod
 *    after write, because overwriting an existing file keeps its old mode). It
 *    is deleted best-effort on stop. The token is never logged and only lives in
 *    memory plus that file.
 *  - `POST /agent-status` with `Authorization: Bearer <token>` (constant-time
 *    compare, different length rejected up front), body ≤ 8KB, body
 *    `{event, toolName?, label?, toolUseId?}`.
 *  - 200 `{ok:true}`, 401 for a missing/wrong token, 400 for non-JSON / missing
 *    event / unknown event, 413 for an oversized body, 405 for non-POST.
 *  - The response carries **no CORS header at all** (the caller is a local
 *    subprocess, never a browser), so the wiring side must invoke
 *    {@link AgentStatusService.handleRequest} *before* the CORS plumbing — same
 *    position as the Bridge's `AGENT_STATUS_PATH` branch in `handleRequest`.
 *  - This is the only route reachable without a browser Origin. The guard
 *    (`guard.ts`) lets an Origin-less `/agent-status` through; the token is
 *    checked here. Any browser Origin (a web page, `null`, …) is refused.
 *
 * Logging goes through the injected `log` — nothing here may write to stdout,
 * and the token is never part of a log line.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";

import { AgentStatus, isAgentStatusEvent } from "./agent-status.js";
import type { AgentStatusEvent, AgentStatusPayload, AgentStatusSnapshot } from "./agent-status.js";

/** Hook reporting route (see the guard exemption in `guard.ts`). */
export const AGENT_STATUS_PATH = "/agent-status";
/** Token file inside `<dataDir>` (i.e. `<FORGE_HUB_DIR>/devtailor/agent-hook-token`), mode 0600. */
export const AGENT_HOOK_TOKEN_FILE = "agent-hook-token";
/** Upper bound for a hook report body. */
export const AGENT_STATUS_MAX_BODY_BYTES = 8 * 1024;

/** SSE event pushed to every client whenever the snapshot changes. */
export interface AgentStatusEventMessage {
  type: "agent_status";
  state: AgentStatusSnapshot["state"];
  label: string;
  toolName: string;
  activeTools: number;
  since: number;
}

export interface AgentStatusServiceOptions {
  /** Directory the token file lives in (`<FORGE_HUB_DIR>/devtailor`). */
  dataDir?: string | null;
  log?: (msg: string) => void;
  /** Fan-out hook: the wiring side sends this to every SSE client. */
  broadcast?: (event: AgentStatusEventMessage) => void;
}

export interface AgentStatusService {
  /** Writes the hook token (called once at construction) and returns its path. */
  readonly tokenPath: string | null;
  /** `POST /agent-status`: guard already ran; the token is verified here. */
  handleRequest: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  /** Turn boundary from the channel side (review written / turn finished). */
  notifyAgentTurn: (kind: "turn_start" | "turn_end") => void;
  /** Current snapshot, read with the 10-minute staleness rule applied. */
  snapshot: () => AgentStatusSnapshot;
  /** Current snapshot as the SSE `agent_status` message (what a new client gets). */
  event: () => AgentStatusEventMessage;
  /** Best-effort token file removal (call on hub/channel stop). */
  dispose: () => void;
}

class BodyError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/** Reads a JSON body, refusing anything over `maxBytes` (Bridge `readJson`). */
function readJson(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let body = "";
    let tooLarge = false;
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      if (tooLarge) return; // keep draining, but stop buffering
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

export function createAgentStatusService(options: AgentStatusServiceOptions = {}): AgentStatusService {
  const log = options.log ?? (() => {});
  const broadcast = options.broadcast ?? (() => {});
  const status = new AgentStatus();

  // ── hook token (randomBytes(16) hex, 0600) ────────────────────────────────
  let agentHookToken: string | null = null;
  let agentHookTokenPath: string | null = null;

  const rotateAgentHookToken = (): void => {
    const token = randomBytes(16).toString("hex"); // 32 hex chars
    agentHookToken = token;
    const dir = options.dataDir;
    if (!dir) {
      agentHookTokenPath = null;
      log("[AgentStatus] no data directory: hook token is memory-only for this process");
      return;
    }
    const path = join(dir, AGENT_HOOK_TOKEN_FILE);
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path, `${token}\n`, { encoding: "utf8", mode: 0o600 });
      // An existing file keeps its old mode when overwritten; force it.
      chmodSync(path, 0o600);
      agentHookTokenPath = path;
      log(`[AgentStatus] hook token written to ${path}`);
    } catch (err) {
      agentHookTokenPath = null;
      log(`[AgentStatus] could not write hook token to ${path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const removeAgentHookToken = (): void => {
    const path = agentHookTokenPath;
    agentHookToken = null;
    agentHookTokenPath = null;
    if (!path) return;
    try {
      unlinkSync(path);
    } catch {
      // Already gone (or never written); nothing to clean up.
    }
  };

  /** Constant-time Bearer comparison; a different length is rejected up front. */
  const isAgentHookAuthorized = (header: string | undefined): boolean => {
    const expected = agentHookToken;
    if (!expected || typeof header !== "string") return false;
    const prefix = "Bearer ";
    if (header.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) return false;
    const given = header.slice(prefix.length).trim();
    const a = Buffer.from(given, "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  };

  // ── state machine + broadcast ─────────────────────────────────────────────

  const agentStatusEvent = (snapshot: AgentStatusSnapshot): AgentStatusEventMessage => ({
    type: "agent_status",
    state: snapshot.state,
    label: snapshot.label,
    toolName: snapshot.toolName,
    activeTools: snapshot.activeTools,
    since: snapshot.since,
  });

  /**
   * Folds one event into the state machine and broadcasts the new snapshot to
   * every SSE client. Channel-internal turn boundaries use the same path.
   */
  const applyAgentStatus = (event: AgentStatusEvent, payload: AgentStatusPayload = {}): AgentStatusSnapshot => {
    const snapshot = status.apply(event, payload, Date.now());
    broadcast(agentStatusEvent(snapshot));
    return snapshot;
  };

  // ── route ─────────────────────────────────────────────────────────────────

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== "POST") {
      // Only the POST report exists; written directly so this route never emits
      // CORS headers.
      res.writeHead(405, { "Content-Type": "application/json", Allow: "POST" });
      res.end(JSON.stringify({ ok: false, error: "Method not allowed" }));
      return;
    }
    // Defence in depth (the Bridge only relied on its guard here): nothing on this
    // path may ever answer a browser. A web page Origin — including the `null`
    // sandbox origin — is refused by the guard already; refusing *any* Origin here
    // keeps that true even if the wiring hands the request over before the guard's
    // verdict is inspected. The hook never sends an Origin.
    if (typeof req.headers.origin === "string") {
      log(`[AgentStatus] denied ${new Date().toISOString()} browser_origin`);
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Forbidden" }));
      req.resume();
      return;
    }
    const authorization = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
    if (!isAgentHookAuthorized(authorization)) {
      // Auditable rejection: never log the header value or the expected token.
      log(`[AgentStatus] denied ${new Date().toISOString()} unauthorized report (${authorization ? "bad_token" : "no_token"})`);
      res.writeHead(401, { "Content-Type": "application/json", "WWW-Authenticate": "Bearer" });
      res.end(JSON.stringify({ ok: false, error: "Unauthorized" }));
      req.resume();
      return;
    }
    let body: unknown;
    try {
      body = await readJson(req, AGENT_STATUS_MAX_BODY_BYTES);
    } catch (err) {
      const failure = err as { status?: number; message?: string };
      res.writeHead(failure?.status === 413 ? 413 : 400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: failure?.message || "Invalid request body" }));
      return;
    }
    const record = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    const event = record.event;
    if (typeof event !== "string" || !event) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Missing event" }));
      return;
    }
    if (!isAgentStatusEvent(event)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Unknown event" }));
      return;
    }
    const payload: AgentStatusPayload = {
      event,
      toolName: typeof record.toolName === "string" ? record.toolName : undefined,
      label: typeof record.label === "string" ? record.label : undefined,
      toolUseId: typeof record.toolUseId === "string" ? record.toolUseId : undefined,
    };
    applyAgentStatus(event, payload);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  };

  rotateAgentHookToken();

  return {
    get tokenPath() {
      return agentHookTokenPath;
    },
    handleRequest,
    notifyAgentTurn(kind) {
      applyAgentStatus(kind, {});
    },
    snapshot() {
      return status.snapshot(Date.now());
    },
    event() {
      return agentStatusEvent(status.snapshot(Date.now()));
    },
    dispose: removeAgentHookToken,
  };
}
