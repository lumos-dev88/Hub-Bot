/**
 * Hub-Bot — HTTP + WebSocket Server Dispatcher
 */

import crypto from "node:crypto";
import type { Server } from "bun";
import type { HubServerConfig, WsBotSocketData } from "./bots/types.js";
import { isLocked, readAuthToken, setLocked, setUnlocked } from "./core/config.js";
import { runHubDoctor, runHubDoctorFix } from "./core/doctor.js";
import {
  AppError,
  apiError,
  apiErrorFromUnknown,
  apiOk,
  resolveRequestId,
  safeDecodeUriComponent,
} from "./core/http.js";
import {
  HttpIdempotencyCache,
  IDEMPOTENCY_KEY_HEADER,
  IDEMPOTENT_REPLAY_HEADER,
  buildIdempotencyCacheKey,
  computeRequestBodyFingerprint,
  validateIdempotencyKey,
} from "./core/idempotency.js";
import { createLogger } from "./core/logger.js";
import {
  handleCancelRestartRequest,
  handleDiagnostics,
  handleHealth,
  handleListRestartRequests,
  handleLogs,
  handleStatus,
  handleSystemEmergencyRestart,
} from "./routes/health.js";
import {
  requestHubRestart,
  type HubRestartRequest,
  type HubRestartResponse,
} from "./bots/hub-restart.js";
import { handleBotRoutes, handleBotWsClose, handleBotWsMessage, handleBotWsOpen } from "./routes/bots.js";
import { handleWorkspaceRoutes } from "./routes/workspaces.js";
import { handleProjectTableRoutes } from "./routes/tables.js";
import { handleTimerRoutes } from "./routes/timers.js";
import { handleActionRoutes } from "./routes/actions.js";
import { handleTodoRoutes } from "./routes/todos.js";
import { handleSettingsRoutes } from "./routes/settings.js";
import { handleTtsRoutes } from "./routes/tts.js";
import { handleNodeRoutes } from "./routes/nodes.js";
import { handleGitManagementRoutes } from "./routes/git.js";
import { handleMcpRoutes } from "./routes/mcp.js";
import { handleGitSmartHttp } from "./git/smart-http.js";
import { getBotManager, type BotRuntimeManager } from "./bots/manager.js";
import { handleBotMcpRequest } from "./mcp/mcp-endpoint.js";
import {
  handleDashboardAuth,
  handleDashboardAuthSession,
  handleDashboardLogout,
  hasDashboardSession,
  isDashboardStaticRequest,
  serveDashboardStaticOrSpa,
} from "./routes/dashboard.js";

const httpLogger = createLogger({ module: "http" });

const WRITE_HTTP_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const NON_IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const BOT_MCP_ROUTE_RE = /^\/mcp\/bots\/([a-zA-Z0-9_-]+)$/;

function safeEqualSecret(a: string, b: string): boolean {
  const digestA = crypto.createHash("sha256").update(a, "utf-8").digest();
  const digestB = crypto.createHash("sha256").update(b, "utf-8").digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

function isLockBypassPath(routePath: string): boolean {
  return (
    routePath === "/unlock" ||
    routePath === "/lock" ||
    routePath === "/dashboard-auth" ||
    routePath === "/dashboard-logout" ||
    routePath.startsWith("/mcp/bots/")
  );
}

function isIdempotencyBypassPath(routePath: string): boolean {
  return (
    routePath === "/mcp" ||
    routePath.startsWith("/mcp/") ||
    routePath === "/ws" ||
    routePath === "/ws/node" ||
    routePath === "/lock" ||
    routePath === "/unlock" ||
    routePath === "/dashboard-auth" ||
    routePath === "/dashboard-logout"
  );
}

function normalizeApiPath(pathname: string): string {
  if (pathname === "/api" || pathname === "/api/") return "/";
  if (pathname.startsWith("/api/")) return pathname.slice(4);
  return pathname;
}

export interface StartHttpServerOptions {
  restartHandler?: (req: HubRestartRequest) => HubRestartResponse;
}

export function startHttpServer(
  config: HubServerConfig,
  manager: BotRuntimeManager = getBotManager(),
  opts?: StartHttpServerOptions,
): Server<WsBotSocketData> {
  const idempotencyCache = new HttpIdempotencyCache();
  const systemRestartHandler = opts?.restartHandler ?? requestHubRestart;

  const server = Bun.serve<WsBotSocketData>({
    port: config.port,
    hostname: config.host,
    idleTimeout: 0,

    websocket: {
      open(ws) {
        if (ws.data?.kind === "edge_node") {
          manager.edgeNodes.handleNodeWsOpen(ws);
          return;
        }
        handleBotWsOpen(ws, manager);
      },
      message(ws, msg) {
        if (ws.data?.kind === "edge_node") {
          manager.edgeNodes.handleNodeWsMessage(ws, msg);
          return;
        }
        handleBotWsMessage(ws, msg, manager);
      },
      close(ws) {
        if (ws.data?.kind === "edge_node") {
          manager.edgeNodes.handleNodeWsClose(ws);
          return;
        }
        handleBotWsClose(ws);
      },
      sendPings: true,
    },

    async fetch(req, srv) {
      const requestId = resolveRequestId(req);
      const startedMs = performance.now();
      const url = new URL(req.url);
      const routePath = normalizeApiPath(url.pathname);
      const isStaticAsset = isDashboardStaticRequest(req, url);

      const finish = (res: Response, skipAccessLog = false): Response => {
        if (!res.headers.has("X-Request-Id")) {
          res.headers.set("X-Request-Id", requestId);
        }
        if (!skipAccessLog) {
          const durationMs = Math.round((performance.now() - startedMs) * 100) / 100;
          const meta = {
            requestId,
            method: req.method,
            path: url.pathname,
            status: res.status,
            durationMs,
            ...(res.headers.get(IDEMPOTENT_REPLAY_HEADER) === "true" ? { idempotentReplay: true } : {}),
          };
          if (res.status >= 500) {
            httpLogger.error(`${req.method} ${url.pathname}`, meta);
          } else if (res.status >= 400) {
            httpLogger.warn(`${req.method} ${url.pathname}`, meta);
          } else if (isStaticAsset || routePath === "/health") {
            httpLogger.debug(`${req.method} ${url.pathname}`, meta);
          } else {
            httpLogger.info(`${req.method} ${url.pathname}`, meta);
          }
        }
        return res;
      };

      // ── Auth ────────────────────────────────────────────────────────────
      const apiToken = readAuthToken();
      const isWsUpgrade = req.method === "GET" && routePath === "/ws";
      const isEdgeNodeWsUpgrade = req.method === "GET" && routePath === "/ws/node";
      const isGitSmartHttpReq = url.pathname.startsWith("/git/");
      const botMcpMatch = BOT_MCP_ROUTE_RE.exec(routePath);
      const isBotMcpReq = Boolean(botMcpMatch);
      const isPublicHealthCheck = req.method === "GET" && routePath === "/health";
      const isDashboardAuthSessionReq = req.method === "GET" && routePath === "/auth/session";
      const isDashboardAuthReq = req.method === "POST" && routePath === "/dashboard-auth";
      const isDashboardLogoutReq = req.method === "POST" && routePath === "/dashboard-logout";
      const hasDashboardCookie = hasDashboardSession(req, apiToken);

      if (isBotMcpReq) {
        // Scoped dual auth for `/mcp/bots/:botId`:
        // 1. Edge node token (`Bearer hn_*`) -> strictly bound to `bot.executionHost.nodeId === pairingId`
        //    (invalid/revoked -> 401; cross-node / local / nonexistent bot -> 403 FORBIDDEN).
        // 2. Hub admin (`timingSafeEqual` master apiToken, valid Dashboard session cookie,
        //    or local dev mode with no apiToken and no bogus Authorization header) -> all bots allowed.
        const mcpBotId = botMcpMatch![1]!;
        const authHeader = (req.headers.get("Authorization") ?? "").trim();
        const bearerToken = /^Bearer\s+/i.test(authHeader)
          ? authHeader.replace(/^Bearer\s+/i, "").trim()
          : "";

        if (bearerToken.startsWith("hn_")) {
          const pairing = manager.edgeNodes.authenticateNodeToken(bearerToken);
          if (!pairing) {
            return finish(
              apiError(requestId, 401, "UNAUTHORIZED", "无效或已吊销的边缘节点配对令牌"),
            );
          }
          const targetBot = manager.store.getBot(mcpBotId);
          const isBoundToNode =
            targetBot?.executionHost?.kind === "edge" &&
            targetBot.executionHost.nodeId === pairing.pairingId;
          if (!isBoundToNode) {
            return finish(
              apiError(requestId, 403, "FORBIDDEN", "边缘节点无权访问该 Bot 的 MCP 端点"),
            );
          }
        } else if (apiToken) {
          const hasAdminBearer = Boolean(bearerToken && safeEqualSecret(bearerToken, apiToken));
          if (!hasAdminBearer && !hasDashboardCookie) {
            return finish(
              apiError(
                requestId,
                401,
                "UNAUTHORIZED",
                "未授权访问，请先登录控制台或提供有效的 API Token",
              ),
            );
          }
        } else if (authHeader) {
          return finish(
            apiError(requestId, 401, "UNAUTHORIZED", "无效的认证令牌"),
          );
        }
      } else if (
        apiToken &&
        !isEdgeNodeWsUpgrade &&
        !isGitSmartHttpReq &&
        !isPublicHealthCheck &&
        !isDashboardAuthSessionReq &&
        !isStaticAsset &&
        !isDashboardAuthReq &&
        !isDashboardLogoutReq
      ) {
        let providedToken = "";
        if (isWsUpgrade) {
          providedToken = url.searchParams.get("token") ?? "";
        } else {
          const authHeader = req.headers.get("Authorization") ?? "";
          providedToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
        }
        const hasBearerToken = Boolean(providedToken && safeEqualSecret(providedToken, apiToken));
        if (!hasBearerToken && !hasDashboardCookie) {
          return finish(apiError(requestId, 401, "UNAUTHORIZED", "未授权访问，请先登录控制台或提供有效的 API Token"));
        }
      }

      // ── Routes ──────────────────────────────────────────────────────────
      try {
        // Internal Bare Git Smart HTTP (`/git/:workspaceId/:repo.git/*` — independent auth, lock guard, no idempotency/SPA)
        if (isGitSmartHttpReq) {
          const gitHttpRes = await handleGitSmartHttp(
            req,
            url,
            {
              gitRepos: manager.gitRepos,
              edgeNodes: manager.edgeNodes,
              isHubLocked: () => manager.isHubLocked(),
            },
            requestId,
          );
          if (gitHttpRes) return finish(gitHttpRes);
        }

        // Edge Node Federation WebSocket (`/ws/node` — authenticated strictly via per-node pairing token)
        if (isEdgeNodeWsUpgrade) {
          const authHeader = req.headers.get("Authorization") ?? "";
          const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
          const nodeToken = bearerToken || (url.searchParams.get("token") ?? "").trim();
          const pairing = manager.edgeNodes.authenticateNodeToken(nodeToken);
          if (!pairing) {
            return finish(apiError(requestId, 401, "UNAUTHORIZED", "无效或已吊销的边缘节点配对令牌"));
          }
          const ok = srv.upgrade(req, {
            data: {
              kind: "edge_node",
              botId: "",
              pairingId: pairing.pairingId,
            },
          });
          if (ok) {
            httpLogger.info(`Edge node WebSocket upgraded`, {
              requestId,
              pairingId: pairing.pairingId,
              path: url.pathname,
            });
            return undefined as unknown as Response;
          }
          return finish(apiError(requestId, 500, "INTERNAL_ERROR", "边缘节点 WebSocket 升级失败"));
        }

        // Multiplexed or Per-Bot WebSocket (`/ws`, `/ws?workspaceId=<id>`, `/ws?bot=<botId>`)
        if (isWsUpgrade) {
          const botId = url.searchParams.get("bot")?.trim() || "";
          const workspaceId = url.searchParams.get("workspaceId")?.trim() || undefined;
          if (botId && !manager.getBotView(botId)) {
            return finish(apiError(requestId, 404, "BOT_NOT_FOUND", `Bot 不存在: ${botId}`));
          }
          const ok = srv.upgrade(req, {
            data: {
              kind: "browser",
              botId,
              ...(workspaceId ? { workspaceId } : {}),
            },
          });
          if (ok) {
            httpLogger.info(`WebSocket upgraded`, {
              requestId,
              ...(botId ? { botId } : { mode: "multiplex" }),
              ...(workspaceId ? { workspaceId } : {}),
              path: url.pathname,
            });
            return undefined as unknown as Response;
          }
          return finish(apiError(requestId, 500, "INTERNAL_ERROR", "WebSocket 升级失败"));
        }

        // Health, Status, Diagnostics, Doctor (read-only) & Logs
        if (req.method === "GET" && routePath === "/health") return finish(handleHealth(requestId));
        if (req.method === "GET" && routePath === "/status") return finish(handleStatus(requestId, manager));
        if (req.method === "GET" && routePath === "/diagnostics") return finish(handleDiagnostics(requestId, manager));
        if (req.method === "GET" && routePath === "/doctor") return finish(apiOk(requestId, runHubDoctor(manager)));
        if (req.method === "GET" && routePath === "/logs") return finish(handleLogs(url, requestId));
        if (req.method === "GET" && routePath === "/system/restart-requests") {
          return finish(handleListRestartRequests(url, requestId, manager));
        }

        // Dashboard Auth
        if (isDashboardAuthSessionReq) return finish(handleDashboardAuthSession(req, apiToken, requestId));
        if (isDashboardAuthReq) return finish(await handleDashboardAuth(req, apiToken, requestId));
        if (isDashboardLogoutReq) return finish(handleDashboardLogout(requestId));

        // Global Emergency Lock Switch (must stay reachable while locked)
        if (req.method === "POST" && routePath === "/lock") {
          if (!isLocked()) setLocked("api");
          return finish(apiOk(requestId, { locked: true }));
        }
        if (req.method === "POST" && routePath === "/unlock") {
          if (isLocked()) setUnlocked();
          return finish(apiOk(requestId, { locked: false }));
        }

        // Gateway-level 423 HUB_LOCKED write guard (after auth, before business routing)
        const upperMethod = req.method.toUpperCase();
        if (WRITE_HTTP_METHODS.has(upperMethod) && !isLockBypassPath(routePath) && manager.isHubLocked()) {
          return finish(
            apiError(
              requestId,
              423,
              "HUB_LOCKED",
              "Hub 当前处于紧急锁定状态，已暂停所有写入操作",
            ),
          );
        }

        // Multi-Bot Streamable HTTP MCP Endpoint (fine-grained read/write lock inside tool-groups)
        const botMcpRes = await handleBotMcpRequest(req, routePath, manager);
        if (botMcpRes) return finish(botMcpRes);

        const dispatchBusinessRoutes = async (): Promise<Response | null> => {
          if (req.method === "POST" && routePath === "/system/restart") {
            return await handleSystemEmergencyRestart(req, requestId, manager, systemRestartHandler);
          }

          const cancelRestartMatch = /^\/system\/restart-requests\/([^/]+)\/cancel$/.exec(routePath);
          if (req.method === "POST" && cancelRestartMatch) {
            return await handleCancelRestartRequest(
              req,
              safeDecodeUriComponent(cancelRestartMatch[1]!, "requestId"),
              requestId,
              manager,
            );
          }

          if (req.method === "POST" && routePath === "/doctor/fix") {
            if (manager.isHubLocked()) {
              return apiError(
                requestId,
                423,
                "HUB_LOCKED",
                "Hub 当前处于紧急锁定状态，已暂停自动修复写入操作",
              );
            }
            return apiOk(requestId, runHubDoctorFix(manager));
          }

          const tableRes = await handleProjectTableRoutes(req, routePath, manager, requestId);
          if (tableRes) return tableRes;

          const wsRes = await handleWorkspaceRoutes(req, routePath, manager, requestId);
          if (wsRes) return wsRes;

          const timerRes = await handleTimerRoutes(req, routePath, manager, requestId);
          if (timerRes) return timerRes;

          const actionRes = await handleActionRoutes(req, routePath, manager, requestId);
          if (actionRes) return actionRes;

          const todoRes = await handleTodoRoutes(req, routePath, manager, requestId);
          if (todoRes) return todoRes;

          const settingsRes = await handleSettingsRoutes(req, routePath, manager, requestId);
          if (settingsRes) return settingsRes;

          const ttsRes = await handleTtsRoutes(req, routePath, manager, requestId);
          if (ttsRes) return ttsRes;

          const nodeRes = await handleNodeRoutes(req, routePath, manager, requestId);
          if (nodeRes) return nodeRes;

          const gitRes = await handleGitManagementRoutes(req, routePath, manager, requestId);
          if (gitRes) return gitRes;

          const mcpRes = await handleMcpRoutes(req, routePath, manager, requestId);
          if (mcpRes) return mcpRes;

          const botRes = await handleBotRoutes(req, routePath, manager, requestId);
          if (botRes) return botRes;

          return null;
        };

        const idempotencyKey =
          !NON_IDEMPOTENT_METHODS.has(upperMethod) && !isIdempotencyBypassPath(routePath)
            ? validateIdempotencyKey(req.headers.get(IDEMPOTENCY_KEY_HEADER))
            : null;

        if (idempotencyKey) {
          const requestFingerprint = await computeRequestBodyFingerprint(
            req,
            idempotencyCache.maxBodyBytes,
          );
          const cacheKey = buildIdempotencyCacheKey(
            upperMethod,
            `${routePath}${url.search}`,
            idempotencyKey,
          );
          const response = await idempotencyCache.execute(
            cacheKey,
            async () => {
              const matched = await dispatchBusinessRoutes();
              return (
                matched ??
                apiError(requestId, 404, "ROUTE_NOT_FOUND", `未找到接口: ${req.method} ${url.pathname}`)
              );
            },
            { requestFingerprint, requestId },
          );
          return finish(response);
        }

        const matchedRes = await dispatchBusinessRoutes();
        if (matchedRes) return finish(matchedRes);

        // Dashboard static assets / SPA fallback (never swallow /api/* or /mcp/* routes)
        if (req.method === "GET" && !url.pathname.startsWith("/api/") && !url.pathname.startsWith("/mcp/")) {
          const staticResponse = serveDashboardStaticOrSpa(url);
          if (staticResponse) return finish(staticResponse, true);
        }

        return finish(apiError(requestId, 404, "ROUTE_NOT_FOUND", `未找到接口: ${req.method} ${url.pathname}`));
      } catch (err) {
        if (!(err instanceof AppError) || err.status >= 500) {
          httpLogger.error("Unhandled HTTP exception", {
            requestId,
            method: req.method,
            path: url.pathname,
            err,
          });
        }
        return finish(apiErrorFromUnknown(requestId, err));
      }
    },
  });

  httpLogger.info(`HTTP server 启动: ${config.host}:${server.port}`, {
    host: config.host,
    port: server.port,
  });
  return server;
}
