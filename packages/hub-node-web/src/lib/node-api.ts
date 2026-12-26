/**
 * Hub-Node Web — Unified REST API Client & ApiEnvelope Unwrapper (`contract/hub-node-v1`)
 */

import type {
  CreateNodeBotPayload,
  InspectChangesResult,
  NodeBotView,
  NodeChatMessage,
  NodeDoctorCheckItem,
  NodeDoctorCheckStatus,
  NodeDoctorReport,
  NodeDoctorSummary,
  NodeHealth,
  NodeInfo,
  NodeLogEntry,
  NodeLogLevel,
  ReconnectUplinkResult,
  UpdateNodeBotPayload,
  UpdateNodeConfigPayload,
} from "./types";

export type {
  NodeDoctorCheckItem,
  NodeDoctorCheckStatus,
  NodeDoctorReport,
  NodeDoctorSummary,
};

export const NODE_AUTH_EVENT = "hub-node-auth-state";

const SESSION_TOKEN_KEY = "hub_node_api_token";

export interface NodeApiErrorInit {
  status: number;
  code: string;
  message: string;
  requestId?: string;
  details?: unknown;
}

export class NodeApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string;
  readonly details?: unknown;

  constructor(init: NodeApiErrorInit) {
    super(init.message);
    this.name = "NodeApiError";
    this.status = init.status;
    this.code = init.code;
    this.requestId = init.requestId ?? "";
    if (init.details !== undefined) {
      this.details = init.details;
    }
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

let nodeBearerToken = readStoredToken();
let nodeAuthRequired = false;

function readStoredToken(): string {
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      return (window.sessionStorage.getItem(SESSION_TOKEN_KEY) ?? "").trim();
    }
  } catch {
    // Ignore restricted storage environments
  }
  return "";
}

function persistStoredToken(token: string): void {
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      if (token) {
        window.sessionStorage.setItem(SESSION_TOKEN_KEY, token);
      } else {
        window.sessionStorage.removeItem(SESSION_TOKEN_KEY);
      }
    }
  } catch {
    // Ignore restricted storage environments
  }
}

export function setNodeBearerToken(token: string): void {
  nodeBearerToken = token.trim();
  persistStoredToken(nodeBearerToken);
  if (nodeBearerToken) {
    nodeAuthRequired = false;
  }
}

export function getNodeBearerToken(): string {
  return nodeBearerToken;
}

export function isNodeAuthRequired(): boolean {
  return nodeAuthRequired;
}

export function getNodeAuthEventTarget(): EventTarget | undefined {
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    return window;
  }
  if (typeof globalThis !== "undefined" && typeof globalThis.dispatchEvent === "function") {
    return globalThis;
  }
  return undefined;
}

export function emitNodeAuthState(required: boolean, message?: string): void {
  if (required) {
    if (nodeAuthRequired) return;
    nodeAuthRequired = true;
  } else {
    nodeAuthRequired = false;
  }
  const target = getNodeAuthEventTarget();
  if (!target) return;
  target.dispatchEvent(
    new CustomEvent(NODE_AUTH_EVENT, {
      detail: { required, message },
    }),
  );
}

export function resetNodeAuthStateForTests(): void {
  nodeBearerToken = "";
  nodeAuthRequired = false;
  persistStoredToken("");
}

/**
 * Exponential backoff with ±25% uniform jitter (`[0.75x, 1.25x]`).
 */
export function computeBackoffWithJitter(
  baseMs: number,
  maxMs: number,
  attempt: number,
  random: () => number = Math.random,
): number {
  const safeBase = Math.max(1, baseMs);
  const safeMax = Math.max(safeBase, maxMs);
  const expDelay = Math.min(safeMax, safeBase * Math.pow(2, Math.max(0, attempt - 1)));
  const r = Math.min(1, Math.max(0, random()));
  const jitterFactor = 0.75 + r * 0.5;
  return Math.max(1, Math.round(expDelay * jitterFactor));
}

function resolveOriginPrefix(): string {
  if (typeof window !== "undefined" && window.location.protocol === "file:") {
    return "http://127.0.0.1:9910";
  }
  return "";
}

export function nodeApiUrl(path: string): string {
  const normalized = path.startsWith("/") ? path : `/${path}`;
  return `${resolveOriginPrefix()}/api${normalized}`;
}

export function nodeRootUrl(path: string): string {
  const normalized = path.startsWith("/") ? path : `/${path}`;
  return `${resolveOriginPrefix()}${normalized}`;
}

export function buildNodeAuthHeaders(
  headers: Record<string, string> = {},
): Record<string, string> {
  if (!nodeBearerToken) return headers;
  return { ...headers, Authorization: `Bearer ${nodeBearerToken}` };
}

/**
 * Unwraps the unified `ApiEnvelope<T>` returned by `hub-node`:
 *   - Success: `{ ok: true, data: T, requestId }` -> returns `data`
 *   - Error: `{ ok: false, error: { code, message, details? }, requestId }` -> throws `NodeApiError`
 */
export async function unwrapNodeApiResponse<T>(res: Response): Promise<T> {
  const headerRequestId =
    res.headers.get("X-Request-Id")?.trim() ||
    res.headers.get("x-request-id")?.trim() ||
    "";

  let rawText = "";
  try {
    rawText = await res.text();
  } catch {
    rawText = "";
  }

  let parsed: unknown;
  let jsonValid = false;
  if (rawText.trim()) {
    try {
      parsed = JSON.parse(rawText);
      jsonValid = true;
    } catch {
      jsonValid = false;
    }
  }

  if (!jsonValid || !parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const code = res.status === 401 ? "UNAUTHORIZED" : "INVALID_RESPONSE";
    const snippet = rawText.trim().slice(0, 160);
    const message = snippet
      ? `HTTP ${res.status}: ${snippet}`
      : `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`;
    if (res.status === 401) {
      emitNodeAuthState(true, message);
    }
    throw new NodeApiError({
      status: res.status,
      code,
      message,
      requestId: headerRequestId,
    });
  }

  const record = parsed as Record<string, unknown>;
  const requestId =
    typeof record.requestId === "string" && record.requestId.trim()
      ? record.requestId.trim()
      : headerRequestId;

  if (!res.ok || record.ok !== true || !("data" in record)) {
    const errField = record.error;
    const errObj =
      errField && typeof errField === "object" && !Array.isArray(errField)
        ? (errField as Record<string, unknown>)
        : undefined;

    const code =
      typeof errObj?.code === "string" && errObj.code.trim()
        ? errObj.code.trim()
        : res.status === 401
          ? "UNAUTHORIZED"
          : record.ok === true && !("data" in record)
            ? "INVALID_ENVELOPE"
            : `HTTP_${res.status}`;

    const message =
      typeof errObj?.message === "string" && errObj.message.trim()
        ? errObj.message
        : typeof errField === "string" && errField.trim()
          ? errField
          : !res.ok
            ? `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`
            : "响应格式不符合 ApiEnvelope 规范";

    const details = errObj?.details;
    if (res.status === 401 || code === "UNAUTHORIZED") {
      emitNodeAuthState(true, message);
    }

    throw new NodeApiError({
      status: res.status,
      code,
      message,
      requestId,
      ...(details !== undefined ? { details } : {}),
    });
  }

  return record.data as T;
}

async function requestJson<T>(
  url: string,
  init: RequestInit = {},
): Promise<T> {
  const incomingHeaders =
    init.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)
      ? (init.headers as Record<string, string>)
      : {};
  const headers = buildNodeAuthHeaders(incomingHeaders);
  const res = await fetch(url, {
    ...init,
    headers,
  });
  return unwrapNodeApiResponse<T>(res);
}

// ── Node Info, Health & Uplink Config ──────────────────────────────────────

export function fetchNodeHealth(): Promise<NodeHealth> {
  return requestJson<NodeHealth>(nodeRootUrl("/health"));
}

export function fetchNodeInfo(): Promise<NodeInfo> {
  return requestJson<NodeInfo>(nodeApiUrl("/node/info"));
}

export function updateNodeConfig(payload: UpdateNodeConfigPayload): Promise<NodeInfo> {
  return requestJson<NodeInfo>(nodeApiUrl("/node/config"), {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export function reconnectHubUplink(): Promise<ReconnectUplinkResult> {
  return requestJson<ReconnectUplinkResult>(nodeApiUrl("/node/uplink/reconnect"), {
    method: "POST",
  });
}

export interface FetchNodeDiagnosticsOptions {
  signal?: AbortSignal;
}

export async function fetchNodeDiagnostics(
  options: FetchNodeDiagnosticsOptions = {},
): Promise<NodeDoctorReport> {
  const data = await requestJson<NodeDoctorReport>(nodeApiUrl("/node/diagnostics"), {
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const checks = Array.isArray(data.checks) ? data.checks : [];
  const okCount = checks.filter((c) => c.status === "ok").length;
  const warnCount = checks.filter((c) => c.status === "warn").length;
  const errorCount = checks.filter((c) => c.status === "error").length;
  const fixableCount = checks.filter((c) => Boolean(c.fixable)).length;
  const derivedStatus: NodeDoctorCheckStatus =
    errorCount > 0 ? "error" : warnCount > 0 ? "warn" : "ok";

  return {
    ...data,
    checks,
    summary: {
      status: data.summary?.status ?? derivedStatus,
      ok: typeof data.summary?.ok === "number" ? data.summary.ok : okCount,
      warn: typeof data.summary?.warn === "number" ? data.summary.warn : warnCount,
      error: typeof data.summary?.error === "number" ? data.summary.error : errorCount,
      fixable:
        typeof data.summary?.fixable === "number"
          ? data.summary.fixable
          : fixableCount,
    },
  };
}

// ── Local Multi-Bot CRUD & Runtime Control ─────────────────────────────────

export async function fetchBots(): Promise<NodeBotView[]> {
  const data = await requestJson<{ bots: NodeBotView[] }>(nodeApiUrl("/bots"));
  return Array.isArray(data.bots) ? data.bots : [];
}

export function createBot(payload: CreateNodeBotPayload): Promise<NodeBotView> {
  return requestJson<NodeBotView>(nodeApiUrl("/bots"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export function updateBot(
  botId: string,
  payload: UpdateNodeBotPayload,
): Promise<NodeBotView> {
  return requestJson<NodeBotView>(nodeApiUrl(`/bots/${encodeURIComponent(botId)}`), {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export function deleteBot(botId: string): Promise<{ deleted: boolean; id: string }> {
  return requestJson<{ deleted: boolean; id: string }>(
    nodeApiUrl(`/bots/${encodeURIComponent(botId)}`),
    { method: "DELETE" },
  );
}

export function startBot(botId: string): Promise<NodeBotView> {
  return requestJson<NodeBotView>(nodeApiUrl(`/bots/${encodeURIComponent(botId)}/start`), {
    method: "POST",
  });
}

export function stopBot(botId: string): Promise<NodeBotView> {
  return requestJson<NodeBotView>(nodeApiUrl(`/bots/${encodeURIComponent(botId)}/stop`), {
    method: "POST",
  });
}

export function restartBot(botId: string): Promise<NodeBotView> {
  return requestJson<NodeBotView>(
    nodeApiUrl(`/bots/${encodeURIComponent(botId)}/restart`),
    { method: "POST" },
  );
}

export function interruptBotRest(botId: string): Promise<{ interrupted: boolean }> {
  return requestJson<{ interrupted: boolean }>(
    nodeApiUrl(`/bots/${encodeURIComponent(botId)}/interrupt`),
    { method: "POST" },
  );
}

export async function fetchBotMessages(
  botId: string,
  limit = 100,
): Promise<{ botId: string; messages: NodeChatMessage[] }> {
  const params = new URLSearchParams({ limit: String(limit) });
  const data = await requestJson<{ botId: string; messages: NodeChatMessage[] }>(
    nodeApiUrl(`/bots/${encodeURIComponent(botId)}/messages?${params.toString()}`),
  );
  return {
    botId: data.botId ?? botId,
    messages: Array.isArray(data.messages) ? data.messages : [],
  };
}

export function sendBotPromptRest(
  botId: string,
  text: string,
): Promise<{ turnId: string; botId: string; accepted: boolean }> {
  return requestJson<{ turnId: string; botId: string; accepted: boolean }>(
    nodeApiUrl(`/bots/${encodeURIComponent(botId)}/prompt`),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    },
  );
}

// ── On-Demand Read-Only Workspace Changes Inspection (Zero WS Push) ────────

export interface FetchBotChangesOptions {
  path?: string;
  refreshBaseline?: boolean;
  signal?: AbortSignal;
}

export async function fetchBotChanges(
  botId: string,
  options: FetchBotChangesOptions = {},
): Promise<InspectChangesResult> {
  const query = new URLSearchParams();
  if (options.path) {
    query.set("path", options.path);
  }
  if (options.refreshBaseline) {
    query.set("refreshBaseline", "true");
  }
  const qs = query.toString();
  const url = nodeApiUrl(
    `/bots/${encodeURIComponent(botId)}/changes${qs ? `?${qs}` : ""}`,
  );
  const data = await requestJson<InspectChangesResult>(url, {
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const files = Array.isArray(data.files) ? data.files : [];
  return {
    ...data,
    files,
    totalFiles: typeof data.totalFiles === "number" ? data.totalFiles : files.length,
  };
}

// ── Local Realtime Logs ────────────────────────────────────────────────────

export interface FetchNodeLogsParams {
  limit?: number;
  botId?: string;
  level?: NodeLogLevel | "";
}

export async function fetchNodeLogs(
  params: FetchNodeLogsParams = {},
): Promise<NodeLogEntry[]> {
  const query = new URLSearchParams();
  query.set("limit", String(params.limit ?? 200));
  if (params.botId) query.set("botId", params.botId);
  if (params.level) query.set("level", params.level);
  const data = await requestJson<{ entries: NodeLogEntry[] }>(
    nodeApiUrl(`/logs?${query.toString()}`),
  );
  return Array.isArray(data.entries) ? data.entries : [];
}
