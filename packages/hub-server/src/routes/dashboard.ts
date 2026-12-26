import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { getConfigFile, getHubDir } from "../core/config.js";
import { apiError, apiErrorFromUnknown, apiOk, resolveRequestId } from "../core/http.js";
import { nullishToUndefined, parseBodyWithSchema, z } from "../core/schema.js";

const DASHBOARD_AUTH_COOKIE = "hub_bot_dashboard";
const DASHBOARD_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60; // 30 days
const DEFAULT_DASHBOARD_USERNAME = "admin";
const DEFAULT_DASHBOARD_PASSWORD = "admin";

const DashboardAuthBodySchema = z.object({
  username: nullishToUndefined(z.string({ error: "字段 username 必须是字符串" })),
  password: nullishToUndefined(z.string({ error: "字段 password 必须是字符串" })),
  token: nullishToUndefined(z.string({ error: "字段 token 必须是字符串" })),
});

export interface DashboardCredentials {
  username: string;
  password: string;
}

export function resolveDashboardCredentials(): DashboardCredentials {
  const envUser = process.env.HUB_DASHBOARD_USERNAME?.trim();
  const envPass = process.env.HUB_DASHBOARD_PASSWORD?.trim();
  if (envUser && envPass) {
    return { username: envUser, password: envPass };
  }
  try {
    const configFile = getConfigFile();
    if (fs.existsSync(configFile)) {
      const parsed = JSON.parse(fs.readFileSync(configFile, "utf-8")) as {
        dashboardAuth?: { username?: unknown; password?: unknown };
      } | null;
      const cfgUser = typeof parsed?.dashboardAuth?.username === "string" ? parsed.dashboardAuth.username.trim() : "";
      const cfgPass = typeof parsed?.dashboardAuth?.password === "string" ? parsed.dashboardAuth.password.trim() : "";
      if (cfgUser && cfgPass) {
        return { username: cfgUser, password: cfgPass };
      }
    }
  } catch {
    // fall back to default credentials
  }
  return {
    username: DEFAULT_DASHBOARD_USERNAME,
    password: DEFAULT_DASHBOARD_PASSWORD,
  };
}

function safeEqualSecret(a: string, b: string): boolean {
  const digestA = crypto.createHash("sha256").update(a, "utf-8").digest();
  const digestB = crypto.createHash("sha256").update(b, "utf-8").digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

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

function dashboardAuthDigest(apiToken: string, creds: DashboardCredentials = resolveDashboardCredentials()): string {
  return crypto
    .createHash("sha256")
    .update(`hub-bot-dashboard:${apiToken}:${creds.username}:${creds.password}`)
    .digest("hex");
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
    try {
      parsed[name] = decodeURIComponent(rest.join("="));
    } catch {
      parsed[name] = rest.join("=");
    }
  }
  const provided = parsed[DASHBOARD_AUTH_COOKIE] ?? "";
  if (!provided) return false;
  return safeEqualSecret(provided, dashboardAuthDigest(apiToken));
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

export function resolveDashboardCacheControl(pathname: string, ext: string): string {
  if (ext === ".html" || pathname === "/" || pathname === "/index.html") {
    return "no-cache, no-store, must-revalidate";
  }
  if (pathname.startsWith("/assets/")) {
    return "public, max-age=31536000, immutable";
  }
  return "no-cache";
}

export function serveDashboardStaticOrSpa(url: URL): Response | null {
  const exactFile = resolveDashboardStaticFile(url.pathname);
  if (exactFile) {
    const ext = path.extname(exactFile).toLowerCase();
    const baseType = DASHBOARD_MIME_TYPES[ext] ?? "application/octet-stream";
    const contentType = ext === ".html" ? "text/html; charset=utf-8" : baseType;
    return new Response(Bun.file(exactFile), {
      headers: {
        "Content-Type": contentType,
        "Cache-Control": resolveDashboardCacheControl(url.pathname, ext),
      },
    });
  }
  const wantsSpaShell = !path.extname(url.pathname) && !url.pathname.startsWith("/api/");
  if (wantsSpaShell) {
    const indexFile = resolveDashboardStaticFile("/");
    if (indexFile) {
      return new Response(Bun.file(indexFile), {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-cache, no-store, must-revalidate",
        },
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
    const body = await parseBodyWithSchema(req, DashboardAuthBodySchema);
    const username = (body.username ?? "").trim();
    const password = body.password ?? "";
    const token = (body.token ?? "").trim();

    const creds = resolveDashboardCredentials();
    const hasPasswordInput = body.username !== undefined || body.password !== undefined;

    if (hasPasswordInput) {
      if (!username || !password) {
        return apiError(requestId, 400, "VALIDATION_ERROR", "请输入用户名和密码", {
          field: !username ? "username" : "password",
        });
      }
      if (!safeEqualSecret(username, creds.username) || !safeEqualSecret(password, creds.password)) {
        return apiError(requestId, 401, "UNAUTHORIZED", "用户名或密码不正确");
      }
    } else if (token) {
      if (!safeEqualSecret(token, apiToken)) {
        return apiError(requestId, 401, "UNAUTHORIZED", "API Token 不正确");
      }
    } else {
      return apiError(requestId, 400, "VALIDATION_ERROR", "请输入用户名和密码", { field: "username" });
    }

    return apiOk(
      requestId,
      { authenticated: true, authRequired: false },
      {
        headers: {
          "Set-Cookie": `${DASHBOARD_AUTH_COOKIE}=${dashboardAuthDigest(apiToken, creds)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${DASHBOARD_COOKIE_MAX_AGE_SECONDS}`,
        },
      },
    );
  } catch (err) {
    return apiErrorFromUnknown(requestId, err);
  }
}

export function handleDashboardAuthSession(
  req: Request,
  apiToken: string,
  requestId: string = resolveRequestId(req),
): Response {
  const authRequired = Boolean(apiToken);
  if (!authRequired) {
    return apiOk(requestId, { authenticated: true, authRequired: false });
  }
  const authHeader = req.headers.get("Authorization") ?? "";
  const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const hasBearer = Boolean(bearerToken && safeEqualSecret(bearerToken, apiToken));
  const authenticated = hasBearer || hasDashboardSession(req, apiToken);
  return apiOk(requestId, { authenticated, authRequired: true });
}

export function handleDashboardLogout(requestId = "req_logout"): Response {
  return apiOk(
    requestId,
    { authenticated: false },
    { headers: { "Set-Cookie": `${DASHBOARD_AUTH_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0` } },
  );
}
