/**
 * Forge Hub — HTTP + WebSocket entry point
 *
 * Thin dispatcher: auth → route → handler. Business logic lives in routes/*.
 */

import type { HubConfig, WsData } from "./types.js";
import { log, isLocked, readAuthToken, redactSensitive } from "./config.js";
import { handleWsOpen, handleWsMessage, handleWsClose } from "./instance-manager.js";
import { triggerLock, triggerUnlock } from "./lock.js";

import { handleHealth, handleStatus, handlePending, handleOverview, handleHistory } from "./routes/health.js";
import { handleSend, handleSendFile, handleSendVoice } from "./routes/send.js";
import { handlePermissionRequest, handleDeletePending, handleDashboardApprove, handleDashboardDeny, handleDashboardDismiss } from "./routes/approval.js";
import { handleInstances, handleChannels, handleSetTag, handleSetDescription, handleSetChannels, handleSetSummary } from "./routes/instances.js";
import { handleHomelandSend, handleHomelandStream, handleHomelandPresence } from "./routes/homeland.js";
import { handleSearch } from "./routes/search.js";
import { handleDevTailorTools, handleDevTailorTool, handleDevTailorReply } from "./routes/devtailor.js";
import { handleBotRoutes, handleBotWsClose, handleBotWsMessage, handleBotWsOpen } from "./routes/bots.js";
import { getBotManager } from "./bots/manager.js";
import { handleBotMcpRequest } from "./bots/mcp-endpoint.js";
import {
  hasDashboardSession, trustedDashboardCorsHeaders,
  isDashboardStaticRequest, serveDashboardStaticOrSpa,
  handleDashboardAuth, handleDashboardLogout,
} from "./routes/dashboard.js";

function normalizeApiPath(pathname: string): string {
  if (pathname === "/api" || pathname === "/api/") return "/";
  if (pathname.startsWith("/api/")) return pathname.slice(4);
  return pathname;
}

export function startServer(config: HubConfig): void {
  Bun.serve<WsData>({
    port: config.port,
    hostname: config.host,
    idleTimeout: 0,

    websocket: {
      open(ws) {
        if (ws.data.kind === "bot") {
          handleBotWsOpen(ws);
        } else {
          handleWsOpen(ws);
        }
      },
      message(ws, msg) {
        if (ws.data.kind === "bot") {
          handleBotWsMessage(ws, msg);
        } else {
          handleWsMessage(ws, msg);
        }
      },
      close(ws) {
        if (ws.data.kind === "bot") {
          handleBotWsClose(ws);
        } else {
          handleWsClose(ws);
        }
      },
      sendPings: true,
    },

    async fetch(req, server) {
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
        if (isWsUpgrade || (req.method === "GET" && routePath === "/homeland/stream")) {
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
        // WebSocket
        if (isWsUpgrade) {
          const botId = url.searchParams.get("bot");
          if (botId) {
            if (!getBotManager().getBotView(botId)) {
              return Response.json({ success: false, error: "bot_not_found" }, { status: 404 });
            }
            const ok = server.upgrade(req, { data: { instanceId: "", kind: "bot", botId } });
            if (ok) return undefined as unknown as Response;
            return new Response("WebSocket upgrade failed", { status: 500 });
          }
          const instanceId = url.searchParams.get("instance");
          if (!instanceId) return new Response("missing instance parameter", { status: 400 });
          const ok = server.upgrade(req, { data: { instanceId, kind: "instance" } });
          if (ok) return undefined as unknown as Response;
          return new Response("WebSocket upgrade failed", { status: 500 });
        }

        // Health / Status
        if (req.method === "GET" && routePath === "/health") return handleHealth();
        if (req.method === "GET" && routePath === "/status") return handleStatus();
        if (req.method === "GET" && routePath === "/overview") return handleOverview();
        if (req.method === "GET" && routePath === "/pending") return handlePending();

        // Dashboard auth
        if (isDashboardAuthReq) return await handleDashboardAuth(req, apiToken);
        if (isDashboardLogoutReq) return handleDashboardLogout();

        // Instances
        if (req.method === "GET" && routePath === "/instances") return handleInstances();
        if (req.method === "GET" && routePath === "/channels") return handleChannels();
        if (req.method === "POST" && (routePath === "/set-tag" || routePath === "/set-name")) return await handleSetTag(req);
        if (req.method === "POST" && routePath === "/set-description") return await handleSetDescription(req);
        if (req.method === "POST" && routePath === "/set-channels") return await handleSetChannels(req);
        if (req.method === "POST" && routePath === "/set-summary") return await handleSetSummary(req);

        // Lock
        if (req.method === "POST" && routePath === "/lock") {
          if (!isLocked()) triggerLock("cli");
          return Response.json({ success: true, locked: true });
        }
        if (req.method === "POST" && routePath === "/unlock") {
          if (isLocked()) triggerUnlock();
          return Response.json({ success: true, locked: false });
        }

        // Lock guard for send endpoints
        if (isLocked() && req.method === "POST" && (routePath === "/send" || routePath === "/send-file" || routePath === "/send-voice")) {
          try {
            const body = await req.json() as { channel?: string; text?: string; instance?: string; path?: string };
            const who = body.instance ?? "unknown";
            const what = body.text?.slice(0, 60) ?? body.path?.split("/").pop() ?? "";
            log(`🔒 出站拦截 [${body.channel ?? "?"}] ${who}: ${what} [已锁定]`);
          } catch { /* body parse best-effort for logging */ }
          return Response.json({ success: false, error: "Hub 已锁定" });
        }

        // DevTailor internal API (hub-client → plugin). Token-authed like everything else here.
        if (req.method === "GET" && routePath === "/devtailor/tools") return handleDevTailorTools();
        if (req.method === "POST" && routePath === "/devtailor/tool") return await handleDevTailorTool(req);
        if (req.method === "POST" && routePath === "/devtailor/reply") return await handleDevTailorReply(req);

        // Multi-Bot management API & Streamable HTTP MCP endpoint
        const botMcpRes = await handleBotMcpRequest(req, routePath);
        if (botMcpRes) return botMcpRes;
        const botRes = await handleBotRoutes(req, routePath);
        if (botRes) return botRes;

        // Send
        if (req.method === "POST" && routePath === "/send") return await handleSend(req);
        if (req.method === "POST" && routePath === "/send-file") return await handleSendFile(req);
        if (req.method === "POST" && routePath === "/send-voice") return await handleSendVoice(req);

        // Approval
        if (req.method === "POST" && routePath === "/permission-request") return await handlePermissionRequest(req);
        if (req.method === "DELETE" && routePath.startsWith("/pending/")) return handleDeletePending(routePath);
        if (req.method === "POST" && routePath.startsWith("/pending/") && routePath.endsWith("/approve")) return handleDashboardApprove(routePath);
        if (req.method === "POST" && routePath.startsWith("/pending/") && routePath.endsWith("/deny")) return handleDashboardDeny(routePath);
        if (req.method === "POST" && routePath.startsWith("/pending/") && routePath.endsWith("/dismiss")) return handleDashboardDismiss(routePath);

        // History
        if (req.method === "GET" && routePath === "/history") return await handleHistory(url);

        // Search
        if (req.method === "GET" && routePath === "/search") return handleSearch(req);

        // Homeland
        if (req.method === "POST" && routePath === "/homeland/send") return await handleHomelandSend(req);
        if (req.method === "GET" && routePath === "/homeland/stream") return handleHomelandStream(req, url, trustedDashboardCorsHeaders(req, url));
        if (req.method === "POST" && routePath === "/homeland/presence") return await handleHomelandPresence(req);

        // Dashboard static files (fallback)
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

  log(`HTTP server 启动: ${config.host}:${config.port}`);
}
