/**
 * DevTailor request guard — ported verbatim (logic-wise) from devtailor-bridge
 * `ws-server.ts#guardRequest`. See DEVTAILOR.md. DO NOT RELAX any rule here:
 * any web page can reach 127.0.0.1:34781 (simple requests skip preflight, DNS
 * rebinding is possible), so this is the only thing between a page and the Hub.
 *
 * Differences from the Bridge: the `/agent-status` hook exemption is NOT
 * ported (no hook route exists in the Hub yet) — everything but GET/OPTIONS
 * /health requires an extension Origin or the extension client header.
 */

import type { IncomingMessage } from "node:http";

/** Optional: pin to a single extension id (chrome-extension://<id>). */
export const EXTENSION_ID_ENV = "DEVTAILOR_EXTENSION_ID";
/** Lower-case header name the extension service worker sends (value: chrome.runtime.id). */
export const EXTENSION_CLIENT_HEADER = "x-devtailor-client";
/** Lower-case header name for per-Bot paired DevTailor token (exchanged via POST /pair). */
export const DEVTAILOR_TOKEN_HEADER = "x-devtailor-token";

export type GuardResult =
  | { allowed: true; origin: string | null; trusted: boolean }
  | { allowed: false; reason: string; status: number };

function pinnedExtensionId(): string {
  return (process.env[EXTENSION_ID_ENV] || "").trim();
}

/** Header value is the extension id (`chrome.runtime.id`); DEVTAILOR_EXTENSION_ID pins it. */
export function validateExtensionClientHeader(value: string | string[] | undefined): string | null {
  if (typeof value !== "string" || !/^[a-z0-9]+$/i.test(value)) return "no_client_header";
  const pinned = pinnedExtensionId();
  if (pinned && pinned !== value) return "extension_id_mismatch";
  return null;
}

export function validateExtensionOrigin(origin: string): string | null {
  const prefix = "chrome-extension://";
  if (!origin.startsWith(prefix)) return "origin_not_extension";
  const id = origin.slice(prefix.length);
  if (!/^[a-z0-9]+$/i.test(id)) return "origin_malformed";
  const pinned = pinnedExtensionId();
  if (pinned && pinned !== id) return "extension_id_mismatch";
  return null;
}

function isAllowedHost(host: string, port: number, allowLan: boolean): boolean {
  if (host === `127.0.0.1:${port}` || host === `localhost:${port}`) return true;
  if (!allowLan) return false;
  // In LAN mode, allow literal IPv4:<port> (e.g. 192.168.1.10:34781) to still block DNS rebinding via arbitrary hostnames.
  const match = /^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}):(\d+)$/.exec(host);
  if (!match) return false;
  if (Number(match[2]) !== port) return false;
  return match[1].split(".").every((octet) => Number(octet) <= 255);
}

/**
 * - Host must be loopback:<port> (or literal IPv4:<port> when allowLan is true, blocking DNS rebinding).
 * - Everything except GET|OPTIONS /health requires an extension Origin or valid X-DevTailor-Client header.
 * - Page Origins never ride on the client header.
 */
export function guardRequest(
  req: IncomingMessage,
  pathname: string,
  port: number,
  allowLan = false,
): GuardResult {
  const host = String(req.headers.host || "").toLowerCase();
  if (!isAllowedHost(host, port, allowLan)) {
    return { allowed: false, reason: "bad_host", status: 403 };
  }

  const rawOrigin = req.headers.origin;
  const origin = typeof rawOrigin === "string" ? rawOrigin : null;
  const isHealth = pathname === "/health" && (req.method === "GET" || req.method === "OPTIONS");

  if (!origin) {
    const clientError = validateExtensionClientHeader(req.headers[EXTENSION_CLIENT_HEADER]);
    if (!clientError) return { allowed: true, origin: null, trusted: true };
    return isHealth
      ? { allowed: true, origin: null, trusted: false }
      : { allowed: false, reason: "missing_origin", status: 403 };
  }
  const originError = validateExtensionOrigin(origin);
  if (originError) {
    // /health stays reachable for liveness checks, but without CORS access or details.
    return isHealth
      ? { allowed: true, origin: null, trusted: false }
      : { allowed: false, reason: originError, status: 403 };
  }
  return { allowed: true, origin, trusted: true };
}

/** One-line denial log. Never includes body, query string or tokens. */
export function formatDenyLog(req: IncomingMessage, pathname: string, reason: string): string {
  let originDesc = "-";
  if (typeof req.headers.origin === "string") {
    try {
      const o = new URL(req.headers.origin);
      originDesc = `${o.protocol}//${o.host}`;
    } catch {
      originDesc = "(unparseable)";
    }
  }
  return `[Guard] ${new Date().toISOString()} denied ${req.method} ${pathname} reason=${reason} origin=${originDesc}`;
}
