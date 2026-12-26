/**
 * Hub-Bot Web — Core Authentication, Health & Unified HTTP Envelope Unwrapper
 */

export const HUB_AUTH_EVENT = "hub-auth-state";

export interface ApiErrorDetail {
  code: string;
  message: string;
  details?: unknown;
}

export interface ApiSuccessEnvelope<T> {
  ok: true;
  data: T;
  requestId: string;
}

export interface ApiErrorEnvelope {
  ok: false;
  error: ApiErrorDetail;
  requestId: string;
}

export type ApiEnvelope<T> = ApiSuccessEnvelope<T> | ApiErrorEnvelope;

export interface HubApiClientErrorInit {
  status: number;
  code: string;
  message: string;
  requestId?: string;
  details?: unknown;
}

export class HubApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string;
  readonly details?: unknown;

  constructor(init: HubApiClientErrorInit) {
    super(init.message);
    this.name = "HubApiClientError";
    this.status = init.status;
    this.code = init.code;
    this.requestId = init.requestId ?? "";
    if (init.details !== undefined) {
      this.details = init.details;
    }
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface HubHealthInfo {
  name: string;
  version: string;
  uptime: number;
  locked: boolean;
}

export interface DashboardAuthData {
  authenticated: true;
  authRequired: boolean;
}

export interface DashboardAuthSessionData {
  authenticated: boolean;
  authRequired: boolean;
}

export interface DashboardLogoutData {
  authenticated: false;
}

let dashboardBearerToken = "";
let authRequiredState = false;

export function apiUrl(path: string): string {
  const normalized = path.startsWith("/") ? path : `/${path}`;
  if (typeof window !== "undefined" && window.location.protocol === "file:") {
    return `http://localhost:9900/api${normalized}`;
  }
  return `/api${normalized}`;
}

export function setDashboardBearerToken(token: string): void {
  dashboardBearerToken = token.trim();
  authRequiredState = false;
}

export function getDashboardBearerToken(): string {
  return dashboardBearerToken;
}

export function isAuthRequired(): boolean {
  return authRequiredState;
}

export function resetAuthEventState(): void {
  authRequiredState = false;
}

/**
 * Exponential backoff with ±25% uniform jitter (`[0.75x, 1.25x]`) to prevent
 * synchronized reconnect storms across clients/streams.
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

export function authHeaders(headers: Record<string, string> = {}): Record<string, string> {
  if (!dashboardBearerToken) return headers;
  return { ...headers, Authorization: `Bearer ${dashboardBearerToken}` };
}

export function credentialsMode(): RequestCredentials {
  if (typeof window !== "undefined" && window.location.protocol === "file:") {
    return "include";
  }
  return "same-origin";
}

export function getAuthEventTarget(): EventTarget | undefined {
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    return window;
  }
  if (typeof globalThis !== "undefined" && typeof globalThis.dispatchEvent === "function") {
    return globalThis;
  }
  return undefined;
}

export function emitAuthState(required: boolean, message?: string): void {
  if (required) {
    // Deduplicate consecutive 401 storms while already awaiting re-authentication
    if (authRequiredState) return;
    authRequiredState = true;
  } else {
    authRequiredState = false;
  }
  const target = getAuthEventTarget();
  if (!target) return;
  target.dispatchEvent(
    new CustomEvent(HUB_AUTH_EVENT, {
      detail: { required, message },
    }),
  );
}

/**
 * Unwraps the unified Hub-Bot HTTP `ApiEnvelope<T>`:
 *   - Success: `{ ok: true, data: T, requestId: string }` -> returns `data`
 *   - Failure: `{ ok: false, error: { code, message, details? }, requestId }` -> throws `HubApiClientError`
 *   - Automatically dispatches `HUB_AUTH_EVENT` (`{ required: true, message }`) on HTTP 401 or `code === "UNAUTHORIZED"`.
 */
export async function unwrapApiResponse<T>(res: Response): Promise<T> {
  const headerRequestId =
    res.headers.get("X-Request-Id")?.trim() || res.headers.get("x-request-id")?.trim() || "";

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
      emitAuthState(true, message);
    }
    throw new HubApiClientError({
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
      emitAuthState(true, message);
    }

    throw new HubApiClientError({
      status: res.status,
      code,
      message,
      requestId,
      ...(details !== undefined ? { details } : {}),
    });
  }

  return record.data as T;
}

export async function fetchHealth(): Promise<HubHealthInfo | null> {
  try {
    const res = await fetch(apiUrl("/health"), {
      credentials: credentialsMode(),
      headers: authHeaders(),
    });
    const data = await unwrapApiResponse<HubHealthInfo>(res);
    return {
      name: typeof data.name === "string" ? data.name : "hub-bot",
      version: typeof data.version === "string" ? data.version : "0.2.0",
      uptime: typeof data.uptime === "number" ? data.uptime : 0,
      locked: Boolean(data.locked),
    };
  } catch {
    return null;
  }
}

export async function fetchDashboardAuthSession(): Promise<DashboardAuthSessionData> {
  try {
    const res = await fetch(apiUrl("/auth/session"), {
      credentials: credentialsMode(),
      headers: authHeaders(),
    });
    if (res.status === 404) {
      return { authenticated: true, authRequired: false };
    }
    if (res.status === 401) {
      return { authenticated: false, authRequired: true };
    }
    if (!res.ok) {
      return { authenticated: true, authRequired: false };
    }
    const parsed: unknown = await res.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      if (record.ok === true && record.data && typeof record.data === "object") {
        const data = record.data as Record<string, unknown>;
        return {
          authenticated: Boolean(data.authenticated),
          authRequired: Boolean(data.authRequired),
        };
      }
    }
    return { authenticated: true, authRequired: false };
  } catch {
    return { authenticated: true, authRequired: false };
  }
}

export type DashboardAuthCredentials = string | { username: string; password: string };

export async function authenticateDashboard(
  credentials: DashboardAuthCredentials,
): Promise<{ success: boolean; authRequired?: boolean; error?: string }> {
  try {
    const payload =
      typeof credentials === "string"
        ? { token: credentials }
        : { username: credentials.username, password: credentials.password };
    const res = await fetch(apiUrl("/dashboard-auth"), {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      credentials: credentialsMode(),
      body: JSON.stringify(payload),
    });
    const data = await unwrapApiResponse<DashboardAuthData>(res);
    if (data.authenticated) {
      emitAuthState(false);
      return { success: true, authRequired: data.authRequired };
    }
    const error = "认证失败";
    emitAuthState(true, error);
    return { success: false, error };
  } catch (err) {
    if (err instanceof HubApiClientError) {
      const error = err.message || "认证失败";
      if (err.status !== 401 && err.code !== "UNAUTHORIZED") {
        emitAuthState(true, error);
      }
      return { success: false, error };
    }
    const error = "认证请求失败";
    emitAuthState(true, error);
    return { success: false, error };
  }
}

export async function logoutDashboard(): Promise<boolean> {
  try {
    const res = await fetch(apiUrl("/dashboard-logout"), {
      method: "POST",
      headers: authHeaders(),
      credentials: credentialsMode(),
    });
    const data = await unwrapApiResponse<DashboardLogoutData>(res);
    setDashboardBearerToken("");
    return data.authenticated === false;
  } catch {
    setDashboardBearerToken("");
    return false;
  }
}
