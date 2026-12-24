import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { getHubDir } from "../core/config.js";
import { apiError, apiErrorFromUnknown, apiOk, optionalString, parseJsonObject, resolveRequestId } from "../core/http.js";

const DASHBOARD_AUTH_COOKIE = "hub_bot_dashboard";

const DASHBOARD_MIME_TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "application/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
};

function dashboardAuthDigest(apiToken: string): string {
  return crypto.createHash("sha256").update(`hub-bot-dashboard:${apiToken}`).digest("hex");
}

function getDashboardDirCandidates(): string[] {
  const hubDir = getHubDir();
  return [
    process.env.HUB_BOT_DASHBOARD_DIR,
    process.env.FORGE_HUB_DASHBOARD_DIR,
    path.join(import.meta.dir, "..", "..", "..", "hub-web", "dist"),
    path.join(hubDir, "hub-web", "dist"),
    path.join(hubDir, "hub-dashboard", "dist"),
  ].filter((entry): entry is string => Boolean(entry));
}

export function hasDashboardSession(req: Request, apiToken: string): boolean {
  if (!apiToken) return false;
  const raw = req.headers.get("Cookie") ?? "";
  const parsed: Record<string, string> = {};
  for (const chunk of raw.split(";")) {
    const [name, ...rest] = chunk.trim().split("=");
    if (!name) continue;
    parsed[name] = decodeURIComponent(rest.join("="));
  }
  return parsed[DASHBOARD_AUTH_COOKIE] === dashboardAuthDigest(apiToken);
}

function resolveDashboardDir(): string | null {
  for (const candidate of getDashboardDirCandidates()) {
    const root = path.resolve(candidate);
    try {
      if (fs.existsSync(path.join(root, "index.html"))) return root;
    } catch {
      // best-effort
    }
  }
  return null;
}

function resolveDashboardStaticFile(pathname: string): string | null {
  const dashboardDir = resolveDashboardDir();
  if (!dashboardDir) return null;
  const rawRelative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const normalizedRelative = path.posix.normalize(rawRelative);
  if (!normalizedRelative || normalizedRelative.startsWith("..")) return null;
  const filePath = path.resolve(dashboardDir, normalizedRelative);
  const dashboardRoot = path.resolve(dashboardDir);
  if (!filePath.startsWith(dashboardRoot + path.sep) && filePath !== dashboardRoot) return null;
  try {
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) return filePath;
  } catch {
    // best-effort
  }
  return null;
}

export function isDashboardStaticRequest(req: Request, url: URL): boolean {
  return req.method === "GET" && resolveDashboardStaticFile(url.pathname) !== null;
}

export function serveDashboardStaticOrSpa(url: URL): Response | null {
  const exactFile = resolveDashboardStaticFile(url.pathname);
  if (exactFile) {
    const ext = path.extname(exactFile).toLowerCase();
    return new Response(Bun.file(exactFile), {
      headers: { "Content-Type": DASHBOARD_MIME_TYPES[ext] ?? "application/octet-stream" },
    });
  }
  const wantsSpaShell = !path.extname(url.pathname) && !url.pathname.startsWith("/api/");
  if (wantsSpaShell) {
    const indexFile = resolveDashboardStaticFile("/");
    if (indexFile) {
      return new Response(Bun.file(indexFile), {
        headers: { "Content-Type": "text/html" },
      });
    }
  }
  return null;
}

export async function handleDashboardAuth(
  req: Request,
  apiToken: string,
  requestId: string = resolveRequestId(req),
): Promise<Response> {
  if (!apiToken) {
    return apiOk(
      requestId,
      { authenticated: true, authRequired: false },
      { headers: { "Set-Cookie": `${DASHBOARD_AUTH_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0` } },
    );
  }
  try {
    const body = await parseJsonObject(req);
    const token = (optionalString(body, "token") ?? "").trim();
    if (!token) {
      return apiError(requestId, 400, "VALIDATION_ERROR", "缺少 API Token", { field: "token" });
    }
    if (token !== apiToken) {
      return apiError(requestId, 401, "UNAUTHORIZED", "API Token 不正确");
    }
    return apiOk(
      requestId,
      { authenticated: true, authRequired: false },
      {
        headers: {
          "Set-Cookie": `${DASHBOARD_AUTH_COOKIE}=${dashboardAuthDigest(apiToken)}; Path=/; HttpOnly; SameSite=Strict`,
        },
      },
    );
  } catch (err) {
    return apiErrorFromUnknown(requestId, err);
  }
}

export function handleDashboardLogout(requestId = "req_logout"): Response {
  return apiOk(
    requestId,
    { authenticated: false },
    { headers: { "Set-Cookie": `${DASHBOARD_AUTH_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0` } },
  );
}
