/**
 * Hub-Bot Web — Core Authentication & Health API
 */

export const HUB_AUTH_EVENT = "hub-auth-state";

export interface HubHealthInfo {
  ok: boolean;
  name: string;
  version: string;
  uptime: number;
  locked: boolean;
}

let dashboardBearerToken = "";

export function apiUrl(path: string): string {
  const normalized = path.startsWith("/") ? path : `/${path}`;
  if (typeof window !== "undefined" && window.location.protocol === "file:") {
    return `http://localhost:9900/api${normalized}`;
  }
  return `/api${normalized}`;
}

export function setDashboardBearerToken(token: string): void {
  dashboardBearerToken = token.trim();
}

export function getDashboardBearerToken(): string {
  return dashboardBearerToken;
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

export function emitAuthState(required: boolean, message?: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent(HUB_AUTH_EVENT, {
      detail: { required, message },
    }),
  );
}

export async function fetchHealth(): Promise<HubHealthInfo | null> {
  try {
    const res = await fetch(apiUrl("/health"), {
      credentials: credentialsMode(),
      headers: authHeaders(),
    });
    if (res.status === 401) {
      emitAuthState(true);
      return null;
    }
    if (!res.ok) return null;
    const data = (await res.json()) as Partial<HubHealthInfo>;
    return {
      ok: Boolean(data.ok ?? true),
      name: typeof data.name === "string" ? data.name : "hub-bot",
      version: typeof data.version === "string" ? data.version : "0.2.0",
      uptime: typeof data.uptime === "number" ? data.uptime : 0,
      locked: Boolean(data.locked),
    };
  } catch {
    return null;
  }
}

export async function authenticateDashboard(token: string): Promise<{ success: boolean; error?: string }> {
  try {
    const res = await fetch(apiUrl("/dashboard-auth"), {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      credentials: credentialsMode(),
      body: JSON.stringify({ token }),
    });
    if (res.ok) {
      emitAuthState(false);
      return { success: true };
    }
    const data = (await res.json().catch(() => ({}))) as { error?: unknown };
    const error = typeof data.error === "string" ? data.error : "认证失败";
    emitAuthState(true, error);
    return { success: false, error };
  } catch {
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
    setDashboardBearerToken("");
    return res.ok;
  } catch {
    setDashboardBearerToken("");
    return false;
  }
}
