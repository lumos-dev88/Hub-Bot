/**
 * Hub-Bot — HTTP + WebSocket Server Dispatcher
 */

import type { Server } from "bun";
import type { HubServerConfig, WsBotSocketData } from "./bots/types.js";
import { isLocked, log, readAuthToken, redactSensitive, setLocked, setUnlocked } from "./core/config.js";
import { handleHealth, handleStatus } from "./routes/health.js";
import { handleBotRoutes, handleBotWsClose, handleBotWsMessage, handleBotWsOpen } from "./routes/bots.js";
import { getBotManager, type BotRuntimeManager } from "./bots/manager.js";
import { handleBotMcpRequest } from "./mcp/mcp-endpoint.js";
import {
  handleDashboardAuth,
  handleDashboardLogout,
  hasDashboardSession,
  isDashboardStaticRequest,
  serveDashboardStaticOrSpa,
} from "./routes/dashboard.js";

function normalizeApiPath(pathname: string): string {
  if (pathname === "/api" || pathname === "/api/") return "/";
  if (pathname.startsWith("/api/")) return pathname.slice(4);
  return pathname;
}

export function startHttpServer(
  config: HubServerConfig,
  manager: BotRuntimeManager = getBotManager(),
): Server<WsBotSocketData> {
  const server = Bun.serve<WsBotSocketData>({
    port: config.port,
    hostname: config.host,
    idleTimeout: 0,

    websocket: {
      open(ws) {
        handleBotWsOpen(ws, manager);
      },
      message(ws, msg) {
        handleBotWsMessage(ws, msg, manager);
      },
      close(ws) {
        handleBotWsClose(ws);
      },
      sendPings: true,
    },

    async fetch(req, srv) {
      const url = new URL(req.url);
      const routePath = normalizeApiPath(url.pathname);

      // ── Auth ────────────────────────────────────────────────────────────
      const apiToken = readAuthToken();
      const isWsUpgrade = req.method === "GET" && routePath === "/ws";
      const isPublicHealthCheck = req.method === "GET" && routePath === "/health";
      const isDashboardStatic = isDashboardStaticRequest(req, url);
      const isDashboardAuthReq = req.method === "POST" && routePath === "/dashboard-auth";
      const isDashboardLogoutReq = req.method === "POST" && routePath === "/dashboard-logout";
      const hasDashboardCookie = hasDashboardSession(req, apiToken);

      if (apiToken && !isPublicHealthCheck && !isDashboardStatic && !isDashboardAuthReq && !isDashboardLogoutReq) {
        let providedToken = "";
        if (isWsUpgrade) {
          providedToken = url.searchParams.get("token") ?? "";
        } else {
          const authHeader = req.headers.get("Authorization") ?? "";
          providedToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
        }
        const hasBearerToken = providedToken === apiToken;
        if (!hasBearerToken && !hasDashboardCookie) {
          return Response.json({ success: false, error: "unauthorized" }, { status: 401 });
        }
      }

      // ── Routes ──────────────────────────────────────────────────────────
      try {
        // Per-Bot WebSocket (`/ws?bot=<botId>`)
        if (isWsUpgrade) {
          const botId = url.searchParams.get("bot");
          if (!botId) {
            return Response.json({ success: false, error: "missing bot parameter" }, { status: 400 });
          }
          if (!manager.getBotView(botId)) {
            return Response.json({ success: false, error: "bot_not_found" }, { status: 404 });
          }
          const ok = srv.upgrade(req, { data: { botId } });
          if (ok) return undefined as unknown as Response;
          return new Response("WebSocket upgrade failed", { status: 500 });
        }

        // Health & Status
        if (req.method === "GET" && routePath === "/health") return handleHealth();
        if (req.method === "GET" && routePath === "/status") return handleStatus();

        // Dashboard Auth
        if (isDashboardAuthReq) return await handleDashboardAuth(req, apiToken);
        if (isDashboardLogoutReq) return handleDashboardLogout();

        // Global Emergency Lock Switch
        if (req.method === "POST" && routePath === "/lock") {
          if (!isLocked()) setLocked("api");
          return Response.json({ success: true, locked: true });
        }
        if (req.method === "POST" && routePath === "/unlock") {
          if (isLocked()) setUnlocked();
          return Response.json({ success: true, locked: false });
        }

        // Multi-Bot Streamable HTTP MCP Endpoint & CRUD Routes
        const botMcpRes = await handleBotMcpRequest(req, routePath, manager);
        if (botMcpRes) return botMcpRes;
        const botRes = await handleBotRoutes(req, routePath, manager);
        if (botRes) return botRes;

        // Dashboard static assets / SPA fallback
        if (req.method === "GET") {
          const staticResponse = serveDashboardStaticOrSpa(url);
          if (staticResponse) return staticResponse;
        }

        return new Response("not found", { status: 404 });
      } catch (err) {
        return Response.json({ success: false, error: redactSensitive(String(err)) }, { status: 500 });
      }
    },
  });

  log(`HTTP server 启动: ${config.host}:${server.port}`);
  return server;
}
